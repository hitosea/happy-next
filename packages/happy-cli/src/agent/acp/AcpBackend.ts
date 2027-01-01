/**
 * AcpBackend - Agent Client Protocol backend using official SDK
 *
 * This module provides a universal backend implementation using the official
 * @agentclientprotocol/sdk. Agent-specific behavior (timeouts, filtering,
 * error handling) is delegated to TransportHandler implementations.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import {
  ClientSideConnection,
  ndJsonStream,
  type Client,
  type Agent,
  type SessionNotification,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type InitializeRequest,
  type NewSessionRequest,
  type NewSessionResponse,
  type LoadSessionResponse,
  type PromptRequest,
  type ContentBlock,
  RequestError,
} from '@agentclientprotocol/sdk';
import { randomUUID } from 'node:crypto';
import type {
  AgentBackend,
  AgentMessage,
  AgentMessageHandler,
  SessionId,
  StartSessionResult,
  McpServerConfig,
  SendPromptOptions,
} from '../core';
import { logger } from '@/ui/logger';
import { delay } from '@/utils/time';
import packageJson from '../../../package.json';

/**
 * Retry configuration for ACP operations
 */
const RETRY_CONFIG = {
  /** Maximum number of retry attempts for init/newSession */
  maxAttempts: 3,
  /** Base delay between retries in ms */
  baseDelayMs: 1000,
  /** Maximum delay between retries in ms */
  maxDelayMs: 5000,
} as const;

/**
 * Delay (ms) before sending the first prompt after a session is created or restored
 * when MCP servers are configured.
 * ACP agents (e.g. Gemini CLI, Antigravity `agy acp`) may return from `session/new`,
 * `session/load`, or `session/resume` before finishing async MCP tool/context binding,
 * causing an immediately following `session/prompt` (such as after idle-subprocess
 * release or system-prompt restart) to race with MCP registration.
 */
export const MCP_DISCOVERY_DELAY_MS = 2000;

import {
  type TransportHandler,
  type StderrContext,
  type ToolNameContext,
  DefaultTransport,
} from '../transport';
import {
  type SessionUpdate,
  type HandlerContext,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_TOOL_CALL_TIMEOUT_MS,
  handleAgentMessageChunk,
  handleAgentThoughtChunk,
  handleToolCallUpdate,
  handleToolCall,
  handleLegacyMessageChunk,
  handlePlanUpdate,
  handleThinkingUpdate,
} from './sessionUpdateHandlers';

/**
 * Extended RequestPermissionRequest with additional fields that may be present
 */
type ExtendedRequestPermissionRequest = RequestPermissionRequest & {
  toolCall?: {
    id?: string;
    toolCallId?: string; // Gemini ACP uses toolCallId (not id)
    kind?: string;
    toolName?: string;
    title?: string; // Gemini ACP: JSON-stringified tool input
    rawInput?: unknown; // ACP standard: raw input parameters sent to the tool
    _meta?: unknown;
    input?: Record<string, unknown>;
    arguments?: Record<string, unknown>;
    content?: Record<string, unknown>;
  };
  kind?: string;
  input?: Record<string, unknown>;
  arguments?: Record<string, unknown>;
  content?: Record<string, unknown>;
  options?: Array<{
    optionId?: string;
    name?: string;
    kind?: string;
  }>;
};

/**
 * Extended SessionNotification with additional fields
 */
type ExtendedSessionNotification = SessionNotification & {
  update?: {
    sessionUpdate?: string;
    toolCallId?: string;
    status?: string;
    kind?: string | unknown;
    content?: {
      text?: string;
      error?: string | { message?: string };
      [key: string]: unknown;
    } | string | unknown;
    locations?: unknown[];
    rawInput?: unknown;
    title?: string;
    messageChunk?: {
      textDelta?: string;
    };
    plan?: unknown;
    entries?: unknown;
    thinking?: unknown;
    [key: string]: unknown;
  };
}

/**
 * Permission handler interface for ACP backends
 */
export interface AcpPermissionHandler {
  /**
   * Handle a tool permission request
   * @param toolCallId - The unique ID of the tool call
   * @param toolName - The name of the tool being called
   * @param input - The input parameters for the tool
   * @returns Promise resolving to permission result with decision
   */
  handleToolCall(
    toolCallId: string,
    toolName: string,
    input: unknown
  ): Promise<{ decision: 'approved' | 'approved_for_session' | 'denied' | 'abort'; mode?: string }>;
}

/**
 * Configuration for AcpBackend
 */
export interface AcpBackendOptions {
  /** Agent name for identification */
  agentName: string;

  /** Working directory for the agent */
  cwd: string;

  /** Command to spawn the ACP agent */
  command: string;

  /** Arguments for the agent command */
  args?: string[];

  /** Environment variables to pass to the agent */
  env?: Record<string, string>;

  /** MCP servers to make available to the agent */
  mcpServers?: Record<string, McpServerConfig>;

  /** Optional permission handler for tool approval */
  permissionHandler?: AcpPermissionHandler;

  /** Transport handler for agent-specific behavior (timeouts, filtering, etc.) */
  transportHandler?: TransportHandler;

  /** Optional callback to check if prompt has change_title instruction */
  hasChangeTitleInstruction?: (prompt: string) => boolean;

  /**
   * Optional function to normalize raw tool names to a prefixed format.
   * Used by agents (like Gemini) that don't prefix MCP tool names with server info.
   * E.g., maps "change_title" → "mcp:happy:change_title"
   */
  normalizeToolName?: (rawName: string) => string;

  /**
   * Agent-native session id to restore instead of creating a new session.
   * Falls back to a new session when the agent cannot restore it; callers
   * compare `getSessionId()` with this value to detect that.
   */
  resumeSessionId?: string;

  /**
   * ACP method used to restore `resumeSessionId`:
   * - `'load'` (default): `session/load` (replays history updates)
   * - `'resume'`: `session/resume` (`unstable_resumeSession`, restores state without replay)
   */
  resumeMethod?: 'load' | 'resume';

  /**
   * Receives the history updates the agent replays during `session/load`. They are
   * not forwarded as live output; this lets the caller rebuild the transcript.
   */
  onReplayedUpdate?: (update: SessionNotification['update']) => void;

  /**
   * Answers the agent's form elicitations (`elicitation/create`, mode `form`). Given, the
   * client declares `elicitation.form`, which some agents require before they offer tools
   * that ask the user (Qoder's AskUserQuestion); leave it out where nobody can answer.
   */
  onElicitation?: (request: AcpElicitationRequest) => Promise<AcpElicitationResponse>;

  /**
   * Extra `_meta` attached to `session/new`, `session/load`, and `session/resume` requests
   * (e.g. Antigravity's `{ antigravity: { systemPrompt: { append } } }`).
   */
  sessionMeta?: Record<string, unknown>;

  /** Optional cleanup hook invoked when the backend is disposed. */
  onDispose?: () => void;

  /**
   * Override the post-session MCP discovery readiness window (ms) before the first
   * prompt. Defaults to `MCP_DISCOVERY_DELAY_MS` when MCP servers are configured, or 0.
   */
  mcpDiscoveryDelayMs?: number;
}

/** An ACP `elicitation/create` request in form mode: a flat JSON Schema for the answers. */
export interface AcpElicitationRequest {
  mode?: 'form' | 'url';
  sessionId?: string;
  toolCallId?: string;
  message?: string;
  requestedSchema?: {
    type?: 'object';
    title?: string;
    properties?: Record<string, AcpElicitationField>;
    required?: string[];
  };
  _meta?: Record<string, unknown>;
}

export interface AcpElicitationField {
  type?: string;
  title?: string;
  description?: string;
  /** Single choice: the allowed values */
  oneOf?: { const: string; title?: string }[];
  /** Multiple choice (`type: 'array'`): the allowed values */
  items?: { anyOf?: { const: string; title?: string }[] };
}

export interface AcpElicitationResponse {
  action: 'accept' | 'decline' | 'cancel';
  content?: Record<string, string | number | boolean | string[]>;
}

const ELICITATION_CREATE = 'elicitation/create';

/**
 * Convert Node.js streams to Web Streams for ACP SDK
 * 
 * NOTE: This function registers event handlers on stdout. If you also register
 * handlers directly on stdout (e.g., for logging), both will fire.
 */
function nodeToWebStreams(
  stdin: Writable, 
  stdout: Readable
): { writable: WritableStream<Uint8Array>; readable: ReadableStream<Uint8Array> } {
  // Convert Node writable to Web WritableStream
  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      return new Promise((resolve, reject) => {
        const ok = stdin.write(chunk, (err) => {
          if (err) {
            logger.debug(`[AcpBackend] Error writing to stdin:`, err);
            reject(err);
          }
        });
        if (ok) {
          resolve();
        } else {
          stdin.once('drain', resolve);
        }
      });
    },
    close() {
      return new Promise((resolve) => {
        stdin.end(resolve);
      });
    },
    abort(reason) {
      stdin.destroy(reason instanceof Error ? reason : new Error(String(reason)));
    }
  });

  // Convert Node readable to Web ReadableStream
  // Filter out non-JSON debug output from gemini CLI (experiments, flags, etc.)
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      stdout.on('data', (chunk: Buffer) => {
        controller.enqueue(new Uint8Array(chunk));
      });
      stdout.on('end', () => {
        controller.close();
      });
      stdout.on('error', (err) => {
        logger.debug(`[AcpBackend] Stdout error:`, err);
        controller.error(err);
      });
    },
    cancel() {
      stdout.destroy();
    }
  });

  return { writable, readable };
}

const NON_RETRYABLE_JSON_RPC_CODES = new Set([
  -32000, // ACP Authentication required
  -32600, // JSON-RPC Invalid request
  -32601, // JSON-RPC Method not found
  -32602, // JSON-RPC Invalid params
]);

/**
 * Normalizes thrown values from the ACP SDK into Error instances without losing
 * JSON-RPC error metadata (`code`, `message`, `data`). The SDK rejects failed
 * requests with plain `{ code, message, data }` objects rather than `Error`s,
 * so `new Error(String(error))` would otherwise turn them into `[object Object]`.
 */
export function normalizeAcpError(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }
  if (typeof error === 'object' && error !== null) {
    const errObj = error as { code?: unknown; message?: unknown; data?: unknown };
    let message: string;
    if (typeof errObj.message === 'string' && errObj.message.trim().length > 0) {
      message = errObj.message;
    } else {
      try {
        message = JSON.stringify(error);
      } catch {
        message = String(error);
      }
    }
    if (typeof errObj.code === 'number') {
      return new RequestError(errObj.code, message, errObj.data);
    }
    const wrapped = new Error(message) as Error & { code?: unknown; data?: unknown };
    if (errObj.code !== undefined) wrapped.code = errObj.code;
    if (errObj.data !== undefined) wrapped.data = errObj.data;
    return wrapped;
  }
  return new Error(String(error));
}

/**
 * Returns true when an ACP startup error (spawn failure or deterministic JSON-RPC
 * error such as `-32000` Authentication required) will not succeed on retry.
 */
export function isNonRetryableAcpStartupError(error: Error, startupFailure?: Error | null): boolean {
  if (startupFailure && error === startupFailure) {
    return true;
  }
  const code = (error as { code?: unknown }).code;
  if (code === 'ENOENT' || code === 'EACCES' || code === 'EPIPE') {
    return true;
  }
  return typeof code === 'number' && NON_RETRYABLE_JSON_RPC_CODES.has(code);
}

/**
 * Helper to run an async operation with retry logic
 */
async function withRetry<T>(
  operation: () => Promise<T>,
  options: {
    operationName: string;
    maxAttempts: number;
    baseDelayMs: number;
    maxDelayMs: number;
    shouldRetry?: (error: Error) => boolean;
    onRetry?: (attempt: number, error: Error) => void;
  }
): Promise<T> {
  let lastError: Error | null = null;

  for (let attempt = 1; attempt <= options.maxAttempts; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = normalizeAcpError(error);

      const shouldRetry = options.shouldRetry ? options.shouldRetry(lastError) : true;
      if (attempt < options.maxAttempts && shouldRetry) {
        // Calculate delay with exponential backoff
        const delayMs = Math.min(
          options.baseDelayMs * Math.pow(2, attempt - 1),
          options.maxDelayMs
        );

        logger.debug(`[AcpBackend] ${options.operationName} failed (attempt ${attempt}/${options.maxAttempts}): ${lastError.message}. Retrying in ${delayMs}ms...`);
        options.onRetry?.(attempt, lastError);

        await delay(delayMs);
      } else {
        break;
      }
    }
  }

  throw lastError;
}

/**
 * ACP backend using the official @agentclientprotocol/sdk
 */
export class AcpBackend implements AgentBackend {
  private listeners: AgentMessageHandler[] = [];
  private process: ChildProcess | null = null;
  private connection: ClientSideConnection | null = null;
  private acpSessionId: string | null = null;
  private disposed = false;
  /** True while `session/load` replays history; replayed updates are not new output. */
  private replayingHistory = false;
  /** True while `session/load` or `session/resume` (and its post-response drain) is executing. */
  private capturingRestoreBaseline = false;
  /** True when a restored session has not yet observed a baseline title or sent a live prompt. */
  private sessionRestored = false;
  /** Last provider-reported session title baseline (prevents stale resume snapshots or duplicates). */
  private knownSessionTitle: string | null = null;
  /** Explicit `/rename` or `/name` target sent by the user in this turn, if any. */
  private requestedRenameTitle: string | null = null;
  /** True when the ACP agent advertised `agentCapabilities.loadSession === true` during initialize(). */
  private loadSessionSupported = false;
  /** True when the ACP agent advertised `agentCapabilities.sessionCapabilities.resume` during initialize(). */
  private resumeSessionSupported = false;
  /** Timestamp (ms) when the current ACP session finished creating/restoring. */
  private sessionReadyAt: number | null = null;
  /** Whether the post-session MCP discovery wait has already been satisfied for this session. */
  private mcpDiscoveryAwaited = false;
  /** Active timer handle for the MCP discovery wait so cancel()/dispose() can interrupt it immediately. */
  private mcpDiscoveryTimer: NodeJS.Timeout | null = null;
  private mcpDiscoveryAbort: (() => void) | null = null;
  /** Monotonic counter incremented on cancel() to abort pre-prompt waits cleanly. */
  private cancelGeneration = 0;

  supportsLoadSession(): boolean {
    return this.loadSessionSupported;
  }
  /** Track active tool calls to prevent duplicate events */
  private activeToolCalls = new Set<string>();
  private toolCallTimeouts = new Map<string, NodeJS.Timeout>();
  /** Track tool call start times for performance monitoring */
  private toolCallStartTimes = new Map<string, number>();
  /** Pending permission requests that need response */
  private pendingPermissions = new Map<string, (response: RequestPermissionResponse) => void>();

  /** Map from permission request ID to real tool call ID for tracking */
  private permissionToToolCallMap = new Map<string, string>();

  /** Map from real tool call ID to tool name for auto-approval */
  private toolCallIdToNameMap = new Map<string, string>();

  /** Cache of in-flight ACP tool calls so bare `requestPermission` payloads can recover title/kind/rawInput */
  private pendingToolCalls = new Map<string, { title?: string; kind?: string; rawInput?: unknown; _meta?: unknown }>();

  /** Track if we just sent a prompt with change_title instruction */
  private recentPromptHadChangeTitle = false;

  /** Track tool calls count since last prompt (to identify first tool call) */
  private toolCallCountSincePrompt = 0;
  /** Timeout for emitting 'idle' status after last message chunk */
  private idleTimeout: NodeJS.Timeout | null = null;

  /** Transport handler for agent-specific behavior */
  private readonly transport: TransportHandler;

  constructor(private options: AcpBackendOptions) {
    this.transport = options.transportHandler ?? new DefaultTransport(options.agentName);
  }

  onMessage(handler: AgentMessageHandler): void {
    this.listeners.push(handler);
  } 

  offMessage(handler: AgentMessageHandler): void {
    const index = this.listeners.indexOf(handler);
    if (index !== -1) {
      this.listeners.splice(index, 1);
    }
  }

  private emit(msg: AgentMessage): void {
    if (this.disposed) return;
    for (const listener of this.listeners) {
      try {
        listener(msg);
      } catch (error) {
        logger.warn('[AcpBackend] Error in message handler:', error);
      }
    }
  }

  async startSession(initialPrompt?: string): Promise<StartSessionResult> {
    if (this.disposed) {
      throw new Error('Backend has been disposed');
    }

    const sessionId = randomUUID();
    this.emit({ type: 'status', status: 'starting' });
    let startupStatusErrorEmitted = false;

    try {
      logger.debug(`[AcpBackend] Starting session: ${sessionId}`);
      // Spawn the ACP agent process
      const args = this.options.args || [];
      
      // On Windows, spawn via cmd.exe to handle .cmd files and PATH resolution
      // This ensures proper stdio piping without shell buffering
      if (process.platform === 'win32') {
        const fullCommand = [this.options.command, ...args].join(' ');
        this.process = spawn('cmd.exe', ['/c', fullCommand], {
          cwd: this.options.cwd,
          env: { ...process.env, ...this.options.env },
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } else {
        this.process = spawn(this.options.command, args, {
          cwd: this.options.cwd,
          env: { ...process.env, ...this.options.env },
          // Use 'pipe' for all stdio to capture output without printing to console
          // stdout and stderr will be handled by our event listeners
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      }
      
      // Ensure stderr doesn't leak to console - redirect to logger only
      // This prevents gemini CLI debug output from appearing in user's console
      if (this.process.stderr) {
        // stderr is already handled by the event listener below
        // but we ensure it doesn't go to parent's stderr
      }

      if (!this.process.stdin || !this.process.stdout || !this.process.stderr) {
        throw new Error('Failed to create stdio pipes');
      }

      let startupFailure: Error | null = null;
      let startupFailureSettled = false;
      let rejectStartupFailure: ((error: Error) => void) | null = null;
      const startupFailurePromise = new Promise<never>((_, reject) => {
        rejectStartupFailure = (error: Error) => {
          if (startupFailureSettled) {
            return;
          }
          startupFailureSettled = true;
          startupFailure = error;
          reject(error);
        };
      });
      const signalStartupFailure = (error: Error) => {
        rejectStartupFailure?.(error);
      };

      // Handle stderr output via transport handler
      this.process.stderr.on('data', (data: Buffer) => {
        const text = data.toString();
        if (!text.trim()) return;

        // Build context for transport handler
        const hasActiveInvestigation = this.transport.isInvestigationTool
          ? Array.from(this.activeToolCalls).some(id => this.transport.isInvestigationTool!(id))
          : false;

        const context: StderrContext = {
          activeToolCalls: this.activeToolCalls,
          hasActiveInvestigation,
        };

        // Log to file (not console)
        if (hasActiveInvestigation) {
          logger.debug(`[AcpBackend] 🔍 Agent stderr (during investigation): ${text.trim()}`);
        } else {
          logger.debug(`[AcpBackend] Agent stderr: ${text.trim()}`);
        }

        // Let transport handler process stderr and optionally emit messages
        if (this.transport.handleStderr) {
          const result = this.transport.handleStderr(text, context);
          if (result.message) {
            this.emit(result.message);
          }
        }
      });

      this.process.on('error', (err) => {
        signalStartupFailure(err);
        // Log to file only, not console
        logger.debug(`[AcpBackend] Process error:`, err);
        startupStatusErrorEmitted = true;
        this.emit({ type: 'status', status: 'error', detail: err.message });
      });

      this.process.on('exit', (code, signal) => {
        if (!this.disposed && code !== 0 && code !== null) {
          signalStartupFailure(new Error(`Exit code: ${code}`));
          logger.debug(`[AcpBackend] Process exited with code ${code}, signal ${signal}`);
          this.emit({ type: 'status', status: 'stopped', detail: `Exit code: ${code}` });
        }
      });

      // Create Web Streams from Node streams
      const streams = nodeToWebStreams(
        this.process.stdin,
        this.process.stdout
      );
      const writable = streams.writable;
      const readable = streams.readable;

      // Filter stdout via transport handler before ACP parsing
      // Some agents output debug info that breaks JSON-RPC parsing
      const transport = this.transport;
      const filteredReadable = new ReadableStream<Uint8Array>({
        async start(controller) {
          const reader = readable.getReader();
          const decoder = new TextDecoder();
          const encoder = new TextEncoder();
          let buffer = '';
          let filteredCount = 0;

          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) {
                // Flush any remaining buffer
                if (buffer.trim()) {
                  const filtered = transport.filterStdoutLine?.(buffer);
                  if (filtered === undefined) {
                    controller.enqueue(encoder.encode(buffer));
                  } else if (filtered !== null) {
                    controller.enqueue(encoder.encode(filtered));
                  } else {
                    filteredCount++;
                  }
                }
                if (filteredCount > 0) {
                  logger.debug(`[AcpBackend] Filtered out ${filteredCount} non-JSON lines from ${transport.agentName} stdout`);
                }
                controller.close();
                break;
              }

              // Decode and accumulate data
              buffer += decoder.decode(value, { stream: true });

              // Process line by line (ndJSON is line-delimited)
              const lines = buffer.split('\n');
              buffer = lines.pop() || ''; // Keep last incomplete line in buffer

              for (const line of lines) {
                if (!line.trim()) continue;

                // Use transport handler to filter lines
                // Note: filterStdoutLine returns null to filter out, string to keep
                // If method not implemented (undefined), pass through original line
                const filtered = transport.filterStdoutLine?.(line);
                if (filtered === undefined) {
                  // Method not implemented, pass through
                  controller.enqueue(encoder.encode(line + '\n'));
                } else if (filtered !== null) {
                  // Method returned transformed line
                  controller.enqueue(encoder.encode(filtered + '\n'));
                } else {
                  // Method returned null, filter out
                  filteredCount++;
                }
              }
            }
          } catch (error) {
            logger.debug(`[AcpBackend] Error filtering stdout stream:`, error);
            controller.error(error);
          } finally {
            reader.releaseLock();
          }
        }
      });

      // Create ndJSON stream for ACP
      const stream = ndJsonStream(writable, filteredReadable);

      // Create Client implementation
      const client: Client = {
        sessionUpdate: async (params: SessionNotification) => {
          if (this.replayingHistory) {
            this.observeReplayedSessionInfo(params);
            this.options.onReplayedUpdate?.(params.update);
            return;
          }
          this.handleSessionUpdate(params);
        },
        requestPermission: async (params: RequestPermissionRequest): Promise<RequestPermissionResponse> => {
          
          const extendedParams = params as ExtendedRequestPermissionRequest;
          const rawToolCall = extendedParams.toolCall;
          // Use toolCallId as the single source of truth for permission ID
          // Gemini ACP uses toolCallId (e.g. "mcp_happy_change_title-xxx"), Claude uses id
          const toolCallId = rawToolCall?.toolCallId || rawToolCall?.id || randomUUID();
          const permissionId = toolCallId;
          // Some ACP servers (e.g. DeepSeek Harness `dsh --profile acp`) send only `{ toolCallId }`
          // in `session/request_permission` after emitting the full details on `tool_call`.
          const cachedToolCall = this.pendingToolCalls.get(toolCallId);
          const toolCall = rawToolCall || cachedToolCall
            ? {
                ...cachedToolCall,
                ...rawToolCall,
                title: rawToolCall?.title ?? cachedToolCall?.title,
                kind: rawToolCall?.kind ?? cachedToolCall?.kind,
                rawInput: rawToolCall?.rawInput !== undefined ? rawToolCall.rawInput : cachedToolCall?.rawInput,
                _meta: rawToolCall?._meta !== undefined ? rawToolCall._meta : cachedToolCall?._meta,
              }
            : undefined;
          const rawKind = toolCall?.kind;
          const identified = toolCall ? this.transport.identifyToolCall?.(toolCall) ?? null : null;
          let toolName = toolCall?.toolName
            || identified?.name
            || (rawKind && rawKind !== 'other' ? rawKind : null)
            || extendedParams.kind
            || 'Unknown tool';
          
          // Extract input/arguments from various possible locations FIRST (before checking toolName)
          // ACP SDK uses rawInput for tool input parameters
          let input: Record<string, unknown> = {};
          if (toolCall) {
            // 1. Prefer the input the transport identified (the real tool's, when the call wraps it),
            //    then rawInput (ACP standard field for tool input)
            const { rawInput } = toolCall;
            if (identified?.input) {
              input = identified.input;
            } else if (rawInput != null && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
              input = rawInput as Record<string, unknown>;
            } else if (rawInput != null && Array.isArray(rawInput)) {
              input = { items: rawInput };
            }
            // 2. Fall back to input/arguments (non-standard but some agents use it)
            else if (toolCall.input || toolCall.arguments) {
              input = toolCall.input || toolCall.arguments || {};
            }
            // 3. Fall back to JSON-parsed title (Gemini legacy: JSON-stringified input in title)
            else if (typeof toolCall.title === 'string' && toolCall.title.startsWith('{')) {
              try { input = JSON.parse(toolCall.title); } catch { input = {}; }
            }
            // 4. Include title as description if no description already present, unless it
            //    titles the call that wraps the identified tool (Qoder's "Allow MCP tool …?")
            if (!input.description && typeof toolCall.title === 'string' && toolCall.title && !identified?.input) {
              input = { ...input, description: toolCall.title };
            }
          } else {
            input = extendedParams.input || extendedParams.arguments || extendedParams.content || {};
          }
          
          // If toolName is "other" or "Unknown tool", try to determine real tool name
          const context: ToolNameContext = {
            recentPromptHadChangeTitle: this.recentPromptHadChangeTitle,
            toolCallCountSincePrompt: this.toolCallCountSincePrompt,
          };
          toolName = this.transport.determineToolName?.(toolName, toolCallId, input, context) ?? toolName;

          const originalToolName = toolCall?.toolName || rawKind || extendedParams.kind || 'Unknown tool';
          if (toolName !== originalToolName) {
            logger.debug(`[AcpBackend] Detected tool name: ${toolName} from toolCallId: ${toolCallId}`);
          }

          // Normalize raw tool names to prefixed format (e.g., "change_title" → "mcp:happy:change_title")
          // This aligns Gemini's unprefixed MCP tool names with Claude/Codex conventions
          if (this.options.normalizeToolName) {
            const normalized = this.options.normalizeToolName(toolName);
            if (normalized !== toolName) {
              logger.debug(`[AcpBackend] Normalized tool name: ${toolName} → ${normalized}`);
              toolName = normalized;
            }
          }
          
          // Increment tool call counter for context tracking
          this.toolCallCountSincePrompt++;
          
          const options = extendedParams.options || [];
          
          // Log permission request for debugging (include full params to understand structure)
          logger.debug(`[AcpBackend] Permission request: tool=${toolName}, toolCallId=${toolCallId}, input=`, JSON.stringify(input));
          logger.debug(`[AcpBackend] Permission request params structure:`, JSON.stringify({
            hasToolCall: !!toolCall,
            toolCallKind: toolCall?.kind,
            toolCallId: toolCall?.toolCallId || toolCall?.id,
            paramsKind: extendedParams.kind,
            paramsKeys: Object.keys(params),
          }, null, 2));
          
          // Emit permission request event for UI/mobile handling
          this.emit({
            type: 'permission-request',
            id: permissionId,
            reason: toolName,
            payload: {
              ...params,
              permissionId,
              toolCallId,
              toolName,
              input,
              options: options.map((opt) => ({
                id: opt.optionId,
                name: opt.name,
                kind: opt.kind,
              })),
            },
          });

          // Use permission handler if provided, otherwise auto-approve
          if (this.options.permissionHandler) {
            try {
              const result = await this.options.permissionHandler.handleToolCall(
                toolCallId,
                toolName,
                input
              );
              
              // Map permission decision to ACP response
              // ACP uses optionId from the request options
              let optionId = 'cancel'; // Default to cancel/deny
              
              if (result.decision === 'approved' || result.decision === 'approved_for_session') {
                // An option named after the mode the app chose (Qoder's ExitPlanMode offers
                // default / acceptEdits / yolo) approves into that mode
                const modeOption = options.find((opt) => opt.kind?.startsWith('allow') && opt.optionId === result.mode);
                // Find the appropriate optionId from the request options
                // Look for 'proceed_once' or 'proceed_always' in options
                const proceedOnceOption = options.find((opt: any) => 
                  opt.optionId === 'proceed_once' || opt.name?.toLowerCase().includes('once')
                );
                const proceedAlwaysOption = options.find((opt: any) =>
                  opt.kind === 'allow_always' || opt.optionId === 'proceed_always' || opt.name?.toLowerCase().includes('always')
                );
                
                if (modeOption?.optionId) {
                  optionId = modeOption.optionId;
                } else if (result.decision === 'approved_for_session' && proceedAlwaysOption) {
                  optionId = proceedAlwaysOption.optionId || 'proceed_always';
                } else if (proceedOnceOption) {
                  optionId = proceedOnceOption.optionId || 'proceed_once';
                } else if (options.length > 0) {
                  // Fallback to first option if no specific match
                  optionId = options[0].optionId || 'proceed_once';
                }
                
                // Emit permission-response so UI can update permission status
                // This is NOT the actual tool result - that arrives later via tool-result event
                this.emit({
                  type: 'permission-response',
                  id: permissionId,
                  approved: true,
                  decision: result.decision,
                  toolName,
                });
              } else {
                // Denied or aborted - find cancel option
                const cancelOption = options.find((opt: any) =>
                  opt.optionId === 'cancel' || opt.name?.toLowerCase().includes('cancel')
                ) ?? options.find((opt) => opt.kind?.startsWith('reject'));
                if (cancelOption) {
                  optionId = cancelOption.optionId || 'cancel';
                }

                // Emit permission-response for denied/aborted
                this.emit({
                  type: 'permission-response',
                  id: permissionId,
                  approved: false,
                  decision: result.decision,
                  toolName,
                });
              }
              
              return { outcome: { outcome: 'selected', optionId } };
            } catch (error) {
              // Log to file only, not console
              logger.debug('[AcpBackend] Error in permission handler:', error);
              // Fallback to deny on error
              return { outcome: { outcome: 'selected', optionId: 'cancel' } };
            }
          }
          
          // Auto-approve with 'proceed_once' if no permission handler
          // optionId must match one from the request options (e.g., 'proceed_once', 'proceed_always', 'cancel')
          const proceedOnceOption = options.find((opt) => 
            opt.optionId === 'proceed_once' || (typeof opt.name === 'string' && opt.name.toLowerCase().includes('once'))
          );
          const defaultOptionId = proceedOnceOption?.optionId || (options.length > 0 && options[0].optionId ? options[0].optionId : 'proceed_once');
          return { outcome: { outcome: 'selected', optionId: defaultOptionId } };
        },
        // The SDK routes requests it has no handler for (elicitation among them) here, unprefixed.
        extMethod: async (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
          if (method === ELICITATION_CREATE && this.options.onElicitation) {
            const request = params as AcpElicitationRequest;
            if (request.mode && request.mode !== 'form') return { action: 'decline' };
            try {
              return { ...await this.options.onElicitation(request) };
            } catch (error) {
              logger.debug('[AcpBackend] Elicitation failed', error);
              return { action: 'cancel' };
            }
          }
          throw RequestError.methodNotFound(method);
        },
      };

      // Create ClientSideConnection
      this.connection = new ClientSideConnection(
        (agent: Agent) => client,
        stream
      );

      // Initialize the connection with timeout and retry
      const initRequest: InitializeRequest = {
        protocolVersion: 1,
        clientCapabilities: {
          fs: {
            readTextFile: false,
            writeTextFile: false,
          },
          // Not in this SDK's schema yet; agents that support it read `elicitation.form`.
          ...(this.options.onElicitation ? { elicitation: { form: {} } } : {}),
        },
        clientInfo: {
          name: 'happy-cli',
          version: packageJson.version,
        },
      };

      const initTimeout = this.transport.getInitTimeout();
      logger.debug(`[AcpBackend] Initializing connection (timeout: ${initTimeout}ms)...`);
      const isNonRetryableStartupError = (error: Error): boolean =>
        isNonRetryableAcpStartupError(error, startupFailure);

      const initResponse = await withRetry(
        async () => {
          let timeoutHandle: NodeJS.Timeout | null = null;
          try {
            const result = await Promise.race([
              startupFailurePromise,
              this.connection!.initialize(initRequest).then((res) => {
                if (timeoutHandle) {
                  clearTimeout(timeoutHandle);
                  timeoutHandle = null;
                }
                return res;
              }),
              new Promise<never>((_, reject) => {
                timeoutHandle = setTimeout(() => {
                  reject(new Error(`Initialize timeout after ${initTimeout}ms - ${this.transport.agentName} did not respond`));
                }, initTimeout);
              }),
            ]);
            return result;
          } finally {
            if (timeoutHandle) {
              clearTimeout(timeoutHandle);
            }
          }
        },
        {
          operationName: 'Initialize',
          maxAttempts: RETRY_CONFIG.maxAttempts,
          baseDelayMs: RETRY_CONFIG.baseDelayMs,
          maxDelayMs: RETRY_CONFIG.maxDelayMs,
          shouldRetry: (error) => !isNonRetryableStartupError(error),
        }
      );
      const agentCapabilities = (
        initResponse as {
          agentCapabilities?: {
            loadSession?: boolean;
            sessionCapabilities?: { resume?: unknown };
          };
        } | null
      )?.agentCapabilities;
      this.loadSessionSupported = Boolean(agentCapabilities?.loadSession);
      this.resumeSessionSupported = agentCapabilities?.sessionCapabilities?.resume != null;
      logger.debug(
        `[AcpBackend] Initialize completed (loadSessionSupported=${this.loadSessionSupported}, resumeSessionSupported=${this.resumeSessionSupported})`,
      );

      // Create a new session with retry
      const mcpServers = this.options.mcpServers
        ? Object.entries(this.options.mcpServers).map(([name, config]) => {
            if ('type' in config && config.type === 'http') {
              // HTTP transport: pass URL directly to ACP agent
              return {
                name,
                type: 'http' as const,
                url: config.url,
                headers: config.headers
                  ? Object.entries(config.headers).map(([hName, value]) => ({ name: hName, value }))
                  : [],
              };
            }
            // STDIO transport: pass command/args/env
            const stdioConfig = config as { command: string; args?: string[]; env?: Record<string, string> };
            return {
              name,
              command: stdioConfig.command,
              args: stdioConfig.args || [],
              env: stdioConfig.env
                ? Object.entries(stdioConfig.env).map(([envName, envValue]) => ({ name: envName, value: envValue }))
                : [],
            };
          })
        : [];

      const newSessionRequest: NewSessionRequest = {
        cwd: this.options.cwd,
        mcpServers: mcpServers as unknown as NewSessionRequest['mcpServers'],
        ...(this.options.sessionMeta ? { _meta: this.options.sessionMeta } : {}),
      };

      const resumeSessionId = this.options.resumeSessionId;
      this.sessionRestored = false;
      this.capturingRestoreBaseline = false;
      this.knownSessionTitle = null;
      this.requestedRenameTitle = null;
      const requestedResumeMethod = this.options.resumeMethod ?? 'load';
      const resumeMethod: 'load' | 'resume' =
        requestedResumeMethod === 'resume' && !this.resumeSessionSupported && this.loadSessionSupported
          ? 'load'
          : requestedResumeMethod;
      let loadedSession: LoadSessionResponse | null = null;
      if (resumeSessionId) {
        if (resumeMethod !== requestedResumeMethod) {
          logger.debug(
            `[AcpBackend] Agent does not advertise session/resume; falling back to session/load for ${resumeSessionId}`,
          );
        }
        logger.debug(`[AcpBackend] Restoring session ${resumeSessionId} via ${resumeMethod}...`);
        this.replayingHistory = resumeMethod === 'load';
        this.capturingRestoreBaseline = true;
        let timeoutHandle: NodeJS.Timeout | null = null;
        try {
          const restoreCall = resumeMethod === 'resume'
            ? this.connection!.unstable_resumeSession({ ...newSessionRequest, sessionId: resumeSessionId })
            : this.connection!.loadSession({ ...newSessionRequest, sessionId: resumeSessionId });
          loadedSession = await Promise.race([
            startupFailurePromise,
            restoreCall,
            new Promise<never>((_, reject) => {
              timeoutHandle = setTimeout(() => {
                reject(new Error(`Restore session timeout after ${initTimeout}ms - ${this.transport.agentName} did not respond`));
              }, initTimeout);
            }),
          ]);
          // Replayed notifications are dispatched asynchronously by the SDK; let them
          // drain before output is forwarded again.
          await new Promise((resolve) => setImmediate(resolve));
        } catch (error) {
          if (error === startupFailure) throw error;
          logger.debug(`[AcpBackend] Could not restore session ${resumeSessionId} via ${resumeMethod}, starting a new one:`, error);
        } finally {
          if (timeoutHandle) clearTimeout(timeoutHandle);
          this.replayingHistory = false;
          this.capturingRestoreBaseline = false;
        }
      }
      if (!loadedSession) {
        this.knownSessionTitle = null;
      }

      logger.debug(loadedSession ? `[AcpBackend] Session loaded` : `[AcpBackend] Creating new session...`);

      const sessionResponse: NewSessionResponse = loadedSession ? { ...loadedSession, sessionId: resumeSessionId! } : await withRetry(
        async () => {
          let timeoutHandle: NodeJS.Timeout | null = null;
          try {
            const result = await Promise.race([
              startupFailurePromise,
              this.connection!.newSession(newSessionRequest).then((res) => {
                if (timeoutHandle) {
                  clearTimeout(timeoutHandle);
                  timeoutHandle = null;
                }
                return res;
              }),
              new Promise<never>((_, reject) => {
                timeoutHandle = setTimeout(() => {
                  reject(new Error(`New session timeout after ${initTimeout}ms - ${this.transport.agentName} did not respond`));
                }, initTimeout);
              }),
            ]);
            return result;
          } finally {
            if (timeoutHandle) {
              clearTimeout(timeoutHandle);
            }
          }
        },
        {
          operationName: 'NewSession',
          maxAttempts: RETRY_CONFIG.maxAttempts,
          baseDelayMs: RETRY_CONFIG.baseDelayMs,
          maxDelayMs: RETRY_CONFIG.maxDelayMs,
          shouldRetry: (error) => !isNonRetryableStartupError(error),
        }
      );
      this.acpSessionId = sessionResponse.sessionId;
      // Keep suppressing a late pre-prompt baseline snapshot if none arrived during restore,
      // until the user actually sends a new prompt.
      this.sessionRestored = loadedSession !== null && this.knownSessionTitle === null;
      this.sessionReadyAt = Date.now();
      this.mcpDiscoveryAwaited = false;
      logger.debug(`[AcpBackend] Session created: ${this.acpSessionId}`);
      this.emitInitialSessionMetadata(sessionResponse);

      this.emitIdleStatus();

      // Send initial prompt if provided (sendPrompt enforces the MCP discovery window).
      if (initialPrompt) {
        this.sendPrompt(sessionId, initialPrompt).catch((error) => {
          const normalizedError = normalizeAcpError(error);
          // Log to file only, not console
          logger.debug('[AcpBackend] Error sending initial prompt:', normalizedError);
        });
      }

      return { sessionId };

    } catch (error) {
      const normalizedError = normalizeAcpError(error);
      // Log to file only, not console
      logger.debug('[AcpBackend] Error starting session:', normalizedError);
      if (!startupStatusErrorEmitted) {
        this.emit({
          type: 'status',
          status: 'error',
          detail: normalizedError.message,
        });
      }
      throw normalizedError;
    }
  }

  /**
   * Create handler context for session update processing
   */
  private createHandlerContext(): HandlerContext {
    return {
      transport: this.transport,
      activeToolCalls: this.activeToolCalls,
      toolCallStartTimes: this.toolCallStartTimes,
      toolCallTimeouts: this.toolCallTimeouts,
      toolCallIdToNameMap: this.toolCallIdToNameMap,
      idleTimeout: this.idleTimeout,
      toolCallCountSincePrompt: this.toolCallCountSincePrompt,
      emit: (msg) => this.emit(msg),
      emitIdleStatus: () => this.emitIdleStatus(),
      clearIdleTimeout: () => {
        if (this.idleTimeout) {
          clearTimeout(this.idleTimeout);
          this.idleTimeout = null;
        }
      },
      setIdleTimeout: (callback, ms) => {
        this.idleTimeout = setTimeout(() => {
          callback();
          this.idleTimeout = null;
        }, ms);
      },
    };
  }

  private emitInitialSessionMetadata(sessionResponse: NewSessionResponse): void {
    // The legacy `modes` / `models` stand in for config options of those categories; an agent
    // sending both (agy lists each model once per thinking level there) would otherwise have
    // its config options overwritten by the stand-ins, which arrive as separate events.
    const configCategories = new Set((sessionResponse.configOptions ?? []).map((option) => option.category));
    if (Array.isArray(sessionResponse.configOptions)) {
      this.emit({
        type: 'event',
        name: 'config_options_update',
        payload: { configOptions: sessionResponse.configOptions },
      });
    }

    if (sessionResponse.modes && !configCategories.has('mode')) {
      this.emit({
        type: 'event',
        name: 'modes_update',
        payload: sessionResponse.modes,
      });
      this.emit({
        type: 'event',
        name: 'current_mode_update',
        payload: { currentModeId: sessionResponse.modes.currentModeId },
      });
    }

    if (sessionResponse.models && !configCategories.has('model')) {
      this.emit({
        type: 'event',
        name: 'models_update',
        payload: sessionResponse.models,
      });
    }
  }

  private normalizeSessionInfoTitle(raw: unknown): string | null {
    if (typeof raw !== 'string') return null;
    const normalized = raw.trim().replace(/\s+/g, ' ');
    return normalized.length > 0 ? normalized : null;
  }

  private extractRequestedRenameTitle(prompt: string): string | null {
    const match = /^\s*\/(rename|name)\s+([\s\S]+)$/i.exec(prompt);
    if (!match) return null;
    return this.normalizeSessionInfoTitle(match[2]);
  }

  private observeReplayedSessionInfo(params: SessionNotification): void {
    const update = (params as ExtendedSessionNotification).update;
    if (!update || (update.sessionUpdate as string | undefined) !== 'session_info_update') {
      return;
    }
    const title = this.normalizeSessionInfoTitle((update as { title?: unknown }).title);
    if (title) {
      this.knownSessionTitle = title;
    }
  }

  private handleSessionUpdate(params: SessionNotification): void {
    const notification = params as ExtendedSessionNotification;
    const update = notification.update;

    if (!update) {
      logger.debug('[AcpBackend] Received session update without update field:', params);
      return;
    }

    const sessionUpdateType = update.sessionUpdate;
    const updateType = sessionUpdateType as string | undefined;

    // Log session updates for debugging (but not every chunk to avoid log spam)
    if (sessionUpdateType !== 'agent_message_chunk') {
      logger.debug(`[AcpBackend] Received session update: ${sessionUpdateType}`, JSON.stringify({
        sessionUpdate: sessionUpdateType,
        toolCallId: update.toolCallId,
        status: update.status,
        kind: update.kind,
        hasContent: !!update.content,
        hasRawInput: !!update.rawInput,
        title: update.title,
        hasLocations: !!update.locations,
      }, null, 2));
    }

    const ctx = this.createHandlerContext();

    // Dispatch to appropriate handler based on update type
    if (sessionUpdateType === 'agent_message_chunk') {
      handleAgentMessageChunk(update as SessionUpdate, ctx);
      return;
    }

    if (sessionUpdateType === 'tool_call_update') {
      if (typeof update.toolCallId === 'string' && update.toolCallId) {
        if (update.status === 'completed' || update.status === 'failed') {
          this.pendingToolCalls.delete(update.toolCallId);
        } else {
          const prev = this.pendingToolCalls.get(update.toolCallId);
          this.pendingToolCalls.set(update.toolCallId, {
            title: update.title ?? prev?.title,
            kind: (typeof update.kind === 'string' ? update.kind : undefined) ?? prev?.kind,
            rawInput: update.rawInput !== undefined ? update.rawInput : prev?.rawInput,
            _meta: (update as { _meta?: unknown })._meta !== undefined ? (update as { _meta?: unknown })._meta : prev?._meta,
          });
        }
      }
      const result = handleToolCallUpdate(update as SessionUpdate, ctx);
      if (result.toolCallCountSincePrompt !== undefined) {
        this.toolCallCountSincePrompt = result.toolCallCountSincePrompt;
      }
      return;
    }

    if (sessionUpdateType === 'agent_thought_chunk') {
      handleAgentThoughtChunk(update as SessionUpdate, ctx);
      return;
    }

    if (sessionUpdateType === 'tool_call') {
      if (typeof update.toolCallId === 'string' && update.toolCallId && update.status !== 'completed' && update.status !== 'failed') {
        this.pendingToolCalls.set(update.toolCallId, {
          title: update.title,
          kind: typeof update.kind === 'string' ? update.kind : undefined,
          rawInput: update.rawInput,
          _meta: (update as { _meta?: unknown })._meta,
        });
      }
      handleToolCall(update as SessionUpdate, ctx);
      return;
    }

    if (sessionUpdateType === 'available_commands_update') {
      const commands = (update as { availableCommands?: { name: string; description?: string }[] }).availableCommands;
      if (Array.isArray(commands)) {
        this.emit({
          type: 'event',
          name: 'available_commands',
          payload: commands,
        });
      }
      return;
    }

    if (updateType === 'config_option_update' || updateType === 'config_options_update') {
      const configOptions = (update as { configOptions?: unknown }).configOptions;
      if (Array.isArray(configOptions)) {
        this.emit({
          type: 'event',
          name: 'config_options_update',
          payload: { configOptions },
        });
      }
      return;
    }

    if (updateType === 'current_mode_update') {
      const currentModeId = (update as { currentModeId?: unknown }).currentModeId;
      if (typeof currentModeId === 'string' && currentModeId.length > 0) {
        this.emit({
          type: 'event',
          name: 'current_mode_update',
          payload: { currentModeId },
        });
      }
      return;
    }

    // How full the context window is (Antigravity sends one after each model request)
    if (updateType === 'usage_update') {
      const { used, size } = update as { used?: unknown; size?: unknown };
      if (typeof used === 'number' && typeof size === 'number' && size > 0) {
        this.emit({ type: 'event', name: 'usage_update', payload: { used, size } });
      }
      return;
    }

    if (updateType === 'session_info_update') {
      const title = this.normalizeSessionInfoTitle((update as { title?: unknown }).title);
      if (!title) {
        return;
      }
      // Baseline session_info_update notifications arriving during session/resume (before the
      // JSON-RPC response returns or while draining immediately after) only seed knownSessionTitle.
      if (this.capturingRestoreBaseline) {
        this.knownSessionTitle = title;
        return;
      }
      const explicitRename = this.requestedRenameTitle !== null && title === this.requestedRenameTitle;
      if (explicitRename) {
        this.requestedRenameTitle = null;
      }
      // On a restored session, a late pre-prompt session_info_update is treated as the
      // provider's existing baseline so stale snapshots never overwrite Happy's session title.
      if (this.sessionRestored && this.knownSessionTitle === null && !explicitRename) {
        this.knownSessionTitle = title;
        this.sessionRestored = false;
        return;
      }
      if (title === this.knownSessionTitle && !explicitRename) {
        return;
      }
      this.knownSessionTitle = title;
      this.emit({
        type: 'event',
        name: 'session_info_update',
        payload: { title, explicitRename },
      });
      return;
    }

    // Handle legacy and auxiliary update types
    handleLegacyMessageChunk(update as SessionUpdate, ctx);
    handlePlanUpdate(update as SessionUpdate, ctx);
    handleThinkingUpdate(update as SessionUpdate, ctx);

    // Log unhandled session update types for debugging
    // Cast to string to avoid TypeScript errors (SDK types don't include all Gemini-specific update types)
    const handledTypes = [
      'agent_message_chunk',
      'tool_call_update',
      'agent_thought_chunk',
      'tool_call',
      'available_commands_update',
      'config_option_update',
      'config_options_update',
      'current_mode_update',
      'usage_update',
      'session_info_update',
    ];
    if (updateType &&
        !handledTypes.includes(updateType) &&
        !update.messageChunk &&
        !update.plan &&
        !update.entries &&
        !update.thinking) {
      logger.debug(`[AcpBackend] Unhandled session update type: ${updateType}`, JSON.stringify(update, null, 2));
    }
  }

  // Promise resolver for waitForIdle - set when waiting for response to complete
  private idleResolver: (() => void) | null = null;
  private waitingForResponse = false;

  /**
   * Builds ACP prompt content blocks (images first, then text).
   */
  private buildPromptContentBlocks(prompt: string, options?: SendPromptOptions): ContentBlock[] {
    const contentBlocks: ContentBlock[] = [];

    if (options?.images && options.images.length > 0) {
      logger.debug(`[AcpBackend] Including ${options.images.length} image(s) in prompt`);
      for (const image of options.images) {
        contentBlocks.push({
          type: 'image',
          data: image.data,
          mimeType: image.mimeType,
        });
      }
    }

    contentBlocks.push({
      type: 'text',
      text: prompt,
    });

    return contentBlocks;
  }

  /**
   * Sends a steered prompt into an already-running turn without resetting in-flight
   * tool call tracking or emitting a new running/error lifecycle status.
   */
  async steerPrompt(sessionId: SessionId, prompt: string, options?: SendPromptOptions): Promise<void> {
    if (this.disposed) {
      throw new Error('Backend has been disposed');
    }

    if (!this.connection || !this.acpSessionId) {
      throw new Error('Session not started');
    }

    const promptRequest: PromptRequest = {
      sessionId: this.acpSessionId,
      prompt: this.buildPromptContentBlocks(prompt, options),
    };

    this.sessionRestored = false;
    this.capturingRestoreBaseline = false;
    logger.debug(`[AcpBackend] Sending steered prompt (length: ${prompt.length}): ${prompt.substring(0, 100)}...`);
    await this.connection.prompt(promptRequest);
    logger.debug('[AcpBackend] Steered prompt settled');
  }

  private getMcpDiscoveryDelayMs(): number {
    if (this.options.mcpDiscoveryDelayMs !== undefined) {
      return Math.max(0, this.options.mcpDiscoveryDelayMs);
    }
    const hasConfiguredMcp = Boolean(
      this.options.mcpServers && Object.keys(this.options.mcpServers).length > 0,
    );
    return hasConfiguredMcp ? MCP_DISCOVERY_DELAY_MS : 0;
  }

  /**
   * Ensures at least `MCP_DISCOVERY_DELAY_MS` has elapsed since session creation/restore
   * before dispatching the first `session/prompt` when MCP servers are configured.
   * When the user sends a prompt later (elapsed >= delay), this is a 0ms no-op.
   */
  private async waitForMcpDiscoveryIfNeeded(): Promise<void> {
    if (this.mcpDiscoveryAwaited) {
      return;
    }

    const delayMs = this.getMcpDiscoveryDelayMs();
    if (delayMs <= 0 || this.sessionReadyAt === null) {
      this.mcpDiscoveryAwaited = true;
      return;
    }

    const remaining = delayMs - (Date.now() - this.sessionReadyAt);
    if (remaining <= 0) {
      this.mcpDiscoveryAwaited = true;
      return;
    }

    logger.debug(`[AcpBackend] Waiting ${remaining}ms for MCP discovery before first prompt`);
    let aborted = false;
    await new Promise<void>((resolve) => {
      this.mcpDiscoveryAbort?.();
      const finish = (wasAborted: boolean) => {
        if (this.mcpDiscoveryTimer) {
          clearTimeout(this.mcpDiscoveryTimer);
          this.mcpDiscoveryTimer = null;
        }
        this.mcpDiscoveryAbort = null;
        aborted = wasAborted;
        resolve();
      };
      this.mcpDiscoveryAbort = () => finish(true);
      this.mcpDiscoveryTimer = setTimeout(() => finish(false), remaining);
    });
    if (!aborted) {
      this.mcpDiscoveryAwaited = true;
    }
  }

  async sendPrompt(sessionId: SessionId, prompt: string, options?: SendPromptOptions): Promise<void> {
    // Check if prompt contains change_title instruction (via optional callback)
    const promptHasChangeTitle = this.options.hasChangeTitleInstruction?.(prompt) ?? false;
    this.requestedRenameTitle = this.extractRequestedRenameTitle(prompt);

    // Reset tool call counter and set flag; tool calls of earlier turns never ask for permission again
    this.toolCallCountSincePrompt = 0;
    this.pendingToolCalls.clear();
    this.recentPromptHadChangeTitle = promptHasChangeTitle;

    if (promptHasChangeTitle) {
      logger.debug('[AcpBackend] Prompt contains change_title instruction - will auto-approve first "other" tool call if it matches pattern');
    }
    if (this.disposed) {
      throw new Error('Backend has been disposed');
    }

    if (!this.connection || !this.acpSessionId) {
      throw new Error('Session not started');
    }

    this.emit({ type: 'status', status: 'running' });
    this.waitingForResponse = true;

    try {
      const startCancelGen = this.cancelGeneration;
      await this.waitForMcpDiscoveryIfNeeded();
      if (this.disposed) {
        throw new Error('Backend has been disposed');
      }
      if (!this.connection || !this.acpSessionId) {
        throw new Error('Session not started');
      }
      if (this.cancelGeneration !== startCancelGen) {
        logger.debug('[AcpBackend] Prompt cancelled while waiting for MCP discovery');
        this.waitingForResponse = false;
        return;
      }

      logger.debug(`[AcpBackend] Sending prompt (length: ${prompt.length}): ${prompt.substring(0, 100)}...`);
      logger.debug(`[AcpBackend] Full prompt: ${prompt}`);

      const promptRequest: PromptRequest = {
        sessionId: this.acpSessionId,
        prompt: this.buildPromptContentBlocks(prompt, options),
      };

      this.sessionRestored = false;
      this.capturingRestoreBaseline = false;
      this.emit({ type: 'event', name: 'prompt_dispatched', payload: {} });
      logger.debug(`[AcpBackend] Prompt request:`, JSON.stringify(promptRequest, null, 2).substring(0, 1000));
      await this.connection.prompt(promptRequest);
      logger.debug('[AcpBackend] Prompt request sent to ACP connection');
      
      // Don't emit 'idle' here - it will be emitted after all message chunks are received
      // The idle timeout in handleSessionUpdate will emit 'idle' after the last chunk

    } catch (error) {
      const normalizedError = normalizeAcpError(error);
      logger.debug('[AcpBackend] Error sending prompt:', normalizedError);
      this.waitingForResponse = false;

      // Extract error details for better error handling
      const code = (normalizedError as { code?: unknown }).code;
      const errorDetail = code !== undefined
        ? JSON.stringify({ code, message: normalizedError.message })
        : normalizedError.message;

      this.emit({
        type: 'status',
        status: 'error',
        detail: errorDetail,
      });
      throw normalizedError;
    }
  }

  /**
   * Wait for the response to complete (idle status after all chunks received)
   * Call this after sendPrompt to wait for Gemini to finish responding
   */
  async waitForResponseComplete(timeoutMs: number = 120000): Promise<void> {
    if (!this.waitingForResponse) {
      return; // Already completed or no prompt sent
    }

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.idleResolver = null;
        this.waitingForResponse = false;
        reject(new Error('Timeout waiting for response to complete'));
      }, timeoutMs);

      this.idleResolver = () => {
        clearTimeout(timeout);
        this.idleResolver = null;
        this.waitingForResponse = false;
        resolve();
      };
    });
  }

  /**
   * Set a session config option value.
   * Returns false when unsupported or when the update fails.
   */
  async setSessionConfigOption(configId: string, value: string): Promise<boolean> {
    if (this.disposed || !this.connection || !this.acpSessionId) {
      return false;
    }

    try {
      const response = await this.connection.setSessionConfigOption({
        sessionId: this.acpSessionId,
        configId,
        value,
      });

      if (Array.isArray(response.configOptions)) {
        this.emit({
          type: 'event',
          name: 'config_options_update',
          payload: { configOptions: response.configOptions },
        });
      }

      return true;
    } catch (error) {
      logger.debug('[AcpBackend] Failed to set session config option:', {
        configId,
        value,
        error,
      });
      return false;
    }
  }

  /**
   * Set the current ACP session mode.
   * Returns false when unsupported or when the update fails.
   */
  async setSessionMode(modeId: string): Promise<boolean> {
    if (this.disposed || !this.connection || !this.acpSessionId) {
      return false;
    }

    try {
      await this.connection.setSessionMode({
        sessionId: this.acpSessionId,
        modeId,
      });

      this.emit({
        type: 'event',
        name: 'current_mode_update',
        payload: { currentModeId: modeId },
      });

      return true;
    } catch (error) {
      logger.debug('[AcpBackend] Failed to set session mode:', { modeId, error });
      return false;
    }
  }

  /**
   * Set the current ACP session model (UNSTABLE ACP capability).
   * Returns false when unsupported or when the update fails.
   */
  async setSessionModel(modelId: string): Promise<boolean> {
    if (this.disposed || !this.connection || !this.acpSessionId) {
      return false;
    }

    if (typeof this.connection.unstable_setSessionModel !== 'function') {
      return false;
    }

    try {
      await this.connection.unstable_setSessionModel({
        sessionId: this.acpSessionId,
        modelId,
      });
      return true;
    } catch (error) {
      logger.debug('[AcpBackend] Failed to set session model:', { modelId, error });
      return false;
    }
  }

  /**
   * Helper to emit idle status and resolve any waiting promises
   */
  private emitIdleStatus(): void {
    this.emit({ type: 'status', status: 'idle' });
    // Resolve any waiting promises
    if (this.idleResolver) {
      logger.debug('[AcpBackend] Resolving idle waiter');
      this.idleResolver();
    }
  }

  /** Agent-native session id, available once `startSession` resolves. */
  getSessionId(): string | null {
    return this.acpSessionId;
  }

  async cancel(sessionId: SessionId): Promise<boolean> {
    this.cancelGeneration++;
    this.mcpDiscoveryAbort?.();
    if (!this.connection || !this.acpSessionId) {
      return false;
    }

    let acked = false;
    this.pendingToolCalls.clear();
    try {
      await this.connection.cancel({ sessionId: this.acpSessionId });
      this.emit({ type: 'status', status: 'stopped', detail: 'Cancelled by user' });
      acked = true;
    } catch (error) {
      // Cancel RPC failure typically means the connection/process is already
      // dead, so no late updates will arrive. We still resolve the waiter below
      // to unblock the main loop — leaving it stuck for 120s is worse.
      logger.debug('[AcpBackend] Error cancelling:', error);
    }

    // Resolve waitForResponseComplete() so the main loop can proceed to cleanup.
    // cancel() emits 'stopped' (not 'idle'), which doesn't trigger idleResolver.
    this.waitingForResponse = false;
    if (this.idleResolver) {
      logger.debug('[AcpBackend] Resolving idle waiter after cancel');
      this.idleResolver();
    }
    return acked;
  }

  /**
   * Emit permission response event for UI/logging purposes.
   *
   * **IMPORTANT:** For ACP backends, this method does NOT send the actual permission
   * response to the agent. The ACP protocol requires synchronous permission handling,
   * which is done inside the `requestPermission` RPC handler via `this.options.permissionHandler`.
   *
   * This method only emits a `permission-response` event for:
   * - UI updates (e.g., closing permission dialogs)
   * - Logging and debugging
   * - Other parts of the CLI that need to react to permission decisions
   *
   * @param requestId - The ID of the permission request
   * @param approved - Whether the permission was granted
   */
  async respondToPermission(requestId: string, approved: boolean): Promise<void> {
    logger.debug(`[AcpBackend] Permission response event (UI only): ${requestId} = ${approved}`);
    this.emit({ type: 'permission-response', id: requestId, approved });
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    
    logger.debug('[AcpBackend] Disposing backend');
    this.disposed = true;
    this.mcpDiscoveryAbort?.();
    if (this.mcpDiscoveryTimer) {
      clearTimeout(this.mcpDiscoveryTimer);
      this.mcpDiscoveryTimer = null;
    }
    this.sessionReadyAt = null;
    this.mcpDiscoveryAwaited = false;

    // Try graceful shutdown first
    if (this.connection && this.acpSessionId) {
      try {
        // Send cancel to stop any ongoing work
        await Promise.race([
          this.connection.cancel({ sessionId: this.acpSessionId }),
          new Promise((resolve) => setTimeout(resolve, 2000)), // 2s timeout for graceful shutdown
        ]);
      } catch (error) {
        logger.debug('[AcpBackend] Error during graceful shutdown:', error);
      }
    }

    // Kill the process
    if (this.process) {
      // Try SIGTERM first, then SIGKILL after timeout
      this.process.kill('SIGTERM');
      
      // Give process 1 second to terminate gracefully
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(() => {
          if (this.process) {
            logger.debug('[AcpBackend] Force killing process');
            this.process.kill('SIGKILL');
          }
          resolve();
        }, 1000);
        
        this.process?.once('exit', () => {
          clearTimeout(timeout);
          resolve();
        });
      });
      
      this.process = null;
    }

    // Clear timeouts
    if (this.idleTimeout) {
      clearTimeout(this.idleTimeout);
      this.idleTimeout = null;
    }

    // Clear state
    this.listeners = [];
    this.connection = null;
    this.acpSessionId = null;
    this.activeToolCalls.clear();
    // Clear all tool call timeouts
    for (const timeout of this.toolCallTimeouts.values()) {
      clearTimeout(timeout);
    }
    this.toolCallTimeouts.clear();
    this.toolCallStartTimes.clear();
    this.pendingPermissions.clear();
    this.pendingToolCalls.clear();
    try {
      this.options.onDispose?.();
    } catch (error) {
      logger.debug('[AcpBackend] Error in onDispose:', error);
    }
  }
}
