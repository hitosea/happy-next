import { ToolCall } from '@/sync/typesMessage';
import { parseMcpResult } from './parseMcpResult';
import { asVirtualHappyPlatformTool } from './happyCliToolAdapter';

function asString(value: unknown): string | null {
    return typeof value === 'string' && value.length > 0 ? value : null;
}

function normalizeOrchestratorToolName(name: string): string {
    return name
        .replace(/__/g, ':')
        .replace(/^mcp:/, '')
        .replace(/^happy:/, '');
}

function extractRunIdFromResult(result: unknown): string | null {
    const parsed = parseMcpResult(result);
    const obj = parsed && typeof parsed === 'object' ? parsed as Record<string, any> : null;

    return (
        asString(obj?.runId)
        ?? asString(obj?.data?.runId)
        ?? asString(obj?.run?.runId)
        ?? asString(obj?.data?.run?.runId)
        ?? asString(obj?.submit?.runId)
        ?? asString(obj?.blocking?.run?.runId)
        ?? null
    );
}

// Tools whose call starts a run, which may still be going once the call has returned
const RUN_STARTING_TOOL_NAMES = new Set(['orchestrator_submit', 'orchestrator_exec', 'orchestrator_transfer']);

function extractRunTitle(tool: ToolCall): string | null {
    const effective = asVirtualHappyPlatformTool(tool) ?? tool;
    const parsed = parseMcpResult(effective.result);
    const obj = parsed && typeof parsed === 'object' ? parsed as Record<string, any> : null;
    // An untitled orchestrator_exec run is named after its command's first line, as the server names it
    const toolName = normalizeOrchestratorToolName(effective.name);
    const command = toolName === 'orchestrator_exec'
        ? asString(effective.input?.command)?.trim().split('\n')[0]
        : null;
    const fromPath = toolName === 'orchestrator_transfer' ? asString(effective.input?.fromPath) : null;
    const toPath = toolName === 'orchestrator_transfer' ? asString(effective.input?.toPath) : null;

    return (
        asString(effective.input?.title)
        ?? asString(obj?.title)
        ?? asString(obj?.data?.title)
        ?? asString(obj?.run?.title)
        ?? asString(obj?.data?.run?.title)
        ?? (command ? `$ ${command}` : null)
        ?? (fromPath && toPath ? `Transfer ${fromPath} → ${toPath}` : null)
    );
}

// Legacy AI orchestrator cards whose standalone `/orchestrator` detail pages were removed.
// Keep rendering them inline in old session transcripts, but disallow click-through navigation.
const LEGACY_NON_NAVIGABLE_ORCHESTRATOR_TOOLS = new Set([
    'orchestrator_submit',
    'orchestrator_list',
    'orchestrator_pend',
    'orchestrator_send_message',
    'orchestrator_cancel',
]);

export function isLegacyOrchestratorTool(tool: ToolCall): boolean {
    const effective = asVirtualHappyPlatformTool(tool) ?? tool;
    return LEGACY_NON_NAVIGABLE_ORCHESTRATOR_TOOLS.has(normalizeOrchestratorToolName(effective.name));
}

export type OrchestratorToolNavigationTarget =
    | { type: 'run'; runId: string; title: string | null; }
    | { type: 'list'; };

/**
 * Legacy `/orchestrator` pages have been retired; no tool card navigates there anymore.
 * `happy context`, `happy exec`, and `happy transfer` open inline tool output detail instead.
 */
export function getOrchestratorToolNavigationTarget(_tool: ToolCall): OrchestratorToolNavigationTarget | null {
    return null;
}

/** The run an `orchestrator_submit`, `orchestrator_exec` or `orchestrator_transfer` call started, or null for any other call. */
export function extractOrchestratorSubmitRunId(tool: ToolCall): string | null {
    const effective = asVirtualHappyPlatformTool(tool) ?? tool;
    if (!RUN_STARTING_TOOL_NAMES.has(normalizeOrchestratorToolName(effective.name))) {
        return null;
    }
    return extractRunIdFromResult(effective.result);
}

export function extractOrchestratorSubmitTitle(tool: ToolCall): string | null {
    return extractRunTitle(tool);
}

export function extractOrchestratorSubmitKind(tool: ToolCall): 'exec' | 'transfer' | 'orchestrator' | null {
    const effective = asVirtualHappyPlatformTool(tool) ?? tool;
    const normalized = normalizeOrchestratorToolName(effective.name);
    if (normalized === 'orchestrator_exec') return 'exec';
    if (normalized === 'orchestrator_transfer') return 'transfer';
    if (normalized === 'orchestrator_submit') return 'orchestrator';
    return null;
}
