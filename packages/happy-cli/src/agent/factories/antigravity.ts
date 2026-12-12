/**
 * Antigravity ACP Backend - Google Antigravity CLI (`agy acp`)
 *
 * `agy acp` switches mode, model and thinking level in place (session/set_mode,
 * session/set_config_option) and restores a conversation with session/load, so one
 * process serves a whole Happy session.
 *
 * agy's tool calls carry no tool name: only an ACP `kind` (`read`, `execute`, `edit`,
 * `other`), a `title`, and its own input in `rawInput` (`{ CommandLine }`, `{ Path, Target,
 * Replacement }`, ...). The tools the app has cards for are told apart by kind and input and
 * given the names and input those cards read; MCP tools by their title, `Run mcp_<server>_<tool>`,
 * or by the lazy `call_mcp_tool` wrapper `{ ServerName, ToolName, Arguments }`.
 */

import type { SessionNotification } from '@agentclientprotocol/sdk';
import type { AntigravityPermissionMode } from 'happy-wire';
import { AcpBackend, type AcpPermissionHandler } from '../acp/AcpBackend';
import type { AgentFactoryOptions, McpServerConfig } from '../core';
import { agentRegistry } from '../core';
import { DefaultTransport, type IdentifiableToolCall, type IdentifiedToolCall } from '../transport';
import { logger } from '@/ui/logger';
import { resolveAntigravityCommand } from '@/antigravity/constants';

export interface AntigravityBackendOptions extends AgentFactoryOptions {
  mcpServers?: Record<string, McpServerConfig>;
  permissionHandler?: AcpPermissionHandler;
  /** Session-level instructions appended to Antigravity's native system prompt via ACP `_meta`. */
  systemPrompt?: string;
  /** Antigravity session id to restore with session/load or session/resume. */
  resumeSessionId?: string;
  /** ACP restore method: `'load'` replays history for backfill; `'resume'` restores in place without replay. */
  resumeMethod?: 'load' | 'resume';
  /** Receives the history agy replays while loading `resumeSessionId`. */
  onReplayedUpdate?: (update: SessionNotification['update']) => void;
}

/** agy's ACP mode for each Happy permission mode; yolo runs in agy's default mode with Happy approving every request. */
export const ANTIGRAVITY_ACP_MODES: Record<AntigravityPermissionMode, string> = {
  default: 'default',
  acceptEdits: 'accept-edits',
  auto: 'auto',
  plan: 'plan',
  yolo: 'default',
};

/**
 * Resolves the ACP mode id to send to `agy acp` for a Happy permission mode.
 * Falls back to `default` when `agy` reported its available modes and does not
 * offer the requested mode (e.g. `auto` without an OS terminal sandbox).
 */
export function resolveAntigravityAcpMode(
  mode: string,
  availableModes?: ReadonlySet<string> | null,
): string {
  const requested = ANTIGRAVITY_ACP_MODES[mode as AntigravityPermissionMode] ?? 'default';
  if (availableModes && availableModes.size > 0 && !availableModes.has(requested)) {
    return 'default';
  }
  return requested;
}

type AntigravityInput = Record<string, unknown>;

/** A checklist entry in the shape TodoWrite renders, keeping `status` backward-compatible with older app versions. */
export interface AntigravityPlanTodo {
  id: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  stepStatus?: 'skipped' | 'failed';
  priority?: 'high' | 'medium' | 'low';
}

const TODO_PRIORITIES = new Set<NonNullable<AntigravityPlanTodo['priority']>>(['high', 'medium', 'low']);

/**
 * Normalizes Antigravity `update_steps` entries (`{ title, status }`) or ACP `plan` entries
 * (`{ content, status, priority }`) into `TodoWrite` todos.
 *
 * `skipped` and `failed` keep `status: 'pending'` alongside `stepStatus` so older app builds
 * still validate the checklist cleanly while newer builds render dedicated styles.
 */
export function antigravityStepsToTodos(payload: unknown): AntigravityPlanTodo[] | null {
  const entries = Array.isArray(payload)
    ? payload
    : payload && typeof payload === 'object' && Array.isArray((payload as { entries?: unknown }).entries)
      ? (payload as { entries: unknown[] }).entries
      : payload && typeof payload === 'object' && Array.isArray((payload as { steps?: unknown }).steps)
        ? (payload as { steps: unknown[] }).steps
        : null;
  if (!entries) return null;

  const todos: AntigravityPlanTodo[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    const rawText = typeof record.title === 'string'
      ? record.title
      : typeof record.content === 'string'
        ? record.content
        : '';
    const content = rawText.trim();
    if (!content) continue;

    let status: AntigravityPlanTodo['status'] = 'pending';
    let stepStatus: AntigravityPlanTodo['stepStatus'];
    switch (record.status) {
      case 'done':
      case 'completed':
        status = 'completed';
        break;
      case 'in_progress':
      case 'inProgress':
        status = 'in_progress';
        break;
      case 'skipped':
        status = 'pending';
        stepStatus = 'skipped';
        break;
      case 'failed':
        status = 'pending';
        stepStatus = 'failed';
        break;
      case 'pending':
      default:
        status = 'pending';
        break;
    }

    const priority = typeof record.priority === 'string' && TODO_PRIORITIES.has(record.priority as NonNullable<AntigravityPlanTodo['priority']>)
      ? record.priority as NonNullable<AntigravityPlanTodo['priority']>
      : undefined;

    todos.push({
      id: `step-${todos.length + 1}`,
      content,
      status,
      ...(stepStatus ? { stepStatus } : {}),
      ...(priority ? { priority } : {}),
    });
  }

  return todos;
}

/** The app's tool for an agy tool call it has a card for, with the input that card reads. */
function antigravityCardTool(kind: unknown, input: AntigravityInput, title?: unknown): IdentifiedToolCall | null {
  if (kind === 'execute' && input.CommandLine !== undefined) {
    return { name: 'Bash', input: { command: input.CommandLine, description: input.toolSummary } };
  }
  if (kind === 'read' && input.Path !== undefined) return { name: 'Read', input: { file_path: input.Path } };
  if (kind === 'edit' && input.Target !== undefined) {
    return { name: 'Edit', input: { file_path: input.Path, old_string: input.Target, new_string: input.Replacement } };
  }
  if (kind === 'edit' && Array.isArray(input.Edits)) {
    const edits = input.Edits.flatMap((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
      const record = entry as AntigravityInput;
      if (typeof record.Target !== 'string' || typeof record.Replacement !== 'string') return [];
      return [{ old_string: record.Target, new_string: record.Replacement }];
    });
    if (edits.length > 0) {
      return { name: 'MultiEdit', input: { file_path: input.Path, edits } };
    }
  }
  if (kind === 'edit' && input.Content !== undefined) return { name: 'Write', input: { file_path: input.Path, content: input.Content } };
  if (kind === 'search' && typeof input.query === 'string' && input.query.trim().length > 0) {
    const domain = typeof input.domain === 'string' && input.domain.trim() ? input.domain.trim() : undefined;
    return {
      name: 'WebSearch',
      input: {
        query: input.query,
        ...(domain ? { allowed_domains: [domain] } : {}),
      },
    };
  }
  const titleStr = typeof title === 'string' ? title.trim() : '';
  const isUpdateStepsTitle = /^(?:Run )?update_steps$/i.test(titleStr);
  const isMcpTitle = titleStr.length > 0 && antigravityMcpToolName(titleStr) !== null;
  if (isUpdateStepsTitle || (kind === 'other' && !isMcpTitle && Array.isArray(input.steps))) {
    const todos = antigravityStepsToTodos(input.steps);
    if (todos && (todos.length > 0 || isUpdateStepsTitle)) {
      return { name: 'TodoWrite', input: { todos } };
    }
  }
  return null;
}

/**
 * agy titles an MCP tool call `Run mcp_<server>_<tool>`; returns the tool in the
 * `mcp__<server>__<tool>` form Happy matches its own tools by, or null for other titles.
 */
export function antigravityMcpToolName(title: string): string | null {
  const match = title.match(/^Run mcp_([a-z0-9-]+?)_(\w+)$/i);
  return match ? `mcp__${match[1]}__${match[2]}` : null;
}

/**
 * Unwraps agy's lazy MCP meta-tool (`call_mcp_tool`), which arrives over ACP with
 * `kind: 'execute'`, `title: 'MCP Tool <tool>'` and `rawInput: { ServerName, ToolName, Arguments }`.
 * Returns the MCP tool in `mcp__<server>__<tool>` form with its unwrapped arguments, or null.
 */
export function unwrapAntigravityMcpCall(rawInput: unknown, title?: unknown): IdentifiedToolCall | null {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) return null;
  const record = rawInput as AntigravityInput;
  const serverName = typeof record.ServerName === 'string' ? record.ServerName.trim() : '';
  const toolName = typeof record.ToolName === 'string' ? record.ToolName.trim() : '';
  if (!serverName || !toolName) return null;

  const hasArguments = 'Arguments' in record;
  const hasMcpTitle = typeof title === 'string' && /^MCP Tool\b/i.test(title.trim());
  if (!hasArguments && !hasMcpTitle) return null;

  let args: AntigravityInput = {};
  const rawArgs = record.Arguments;
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    args = rawArgs as AntigravityInput;
  } else if (typeof rawArgs === 'string' && rawArgs.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        args = parsed as AntigravityInput;
      }
    } catch {
      // Leave args empty when a stringified payload does not parse as a JSON object.
    }
  }

  return {
    name: `mcp__${serverName}__${toolName}`,
    input: args,
  };
}

export class AntigravityTransport extends DefaultTransport {
  identifyToolCall(toolCall: IdentifiableToolCall): IdentifiedToolCall | null {
    const input = toolCall.rawInput && typeof toolCall.rawInput === 'object' && !Array.isArray(toolCall.rawInput)
      ? toolCall.rawInput as AntigravityInput
      : {};
    const card = antigravityCardTool(toolCall.kind, input, toolCall.title);
    if (card) return { name: card.name, input: Object.fromEntries(Object.entries(card.input ?? {}).filter(([, value]) => value !== undefined)) };
    const mcpName = typeof toolCall.title === 'string' ? antigravityMcpToolName(toolCall.title) : null;
    if (mcpName) {
      // toolSummary is agy's own note on the call, not the tool's input.
      const { toolSummary: _summary, ...mcpInput } = input;
      return { name: mcpName, input: mcpInput };
    }
    return unwrapAntigravityMcpCall(input, toolCall.title);
  }
}

const antigravityTransport = new AntigravityTransport('antigravity');

export function createAntigravityBackend(options: AntigravityBackendOptions): AcpBackend {
  const command = resolveAntigravityCommand();
  const systemPrompt = options.systemPrompt?.trim() || undefined;
  logger.debug('[Antigravity] Creating ACP backend', {
    command,
    cwd: options.cwd,
    resumeSessionId: options.resumeSessionId,
    resumeMethod: options.resumeMethod,
    hasSystemPrompt: Boolean(systemPrompt),
    mcpServerCount: options.mcpServers ? Object.keys(options.mcpServers).length : 0,
  });

  return new AcpBackend({
    agentName: 'antigravity',
    cwd: options.cwd,
    command,
    args: ['acp'],
    env: options.env,
    mcpServers: options.mcpServers,
    permissionHandler: options.permissionHandler,
    transportHandler: antigravityTransport,
    resumeSessionId: options.resumeSessionId,
    resumeMethod: options.resumeMethod,
    onReplayedUpdate: options.onReplayedUpdate,
    ...(systemPrompt ? { sessionMeta: { antigravity: { systemPrompt: { append: systemPrompt } } } } : {}),
  });
}

export function registerAntigravityAgent(): void {
  agentRegistry.register('antigravity', (opts) => createAntigravityBackend(opts));
  logger.debug('[Antigravity] Registered with agent registry');
}
