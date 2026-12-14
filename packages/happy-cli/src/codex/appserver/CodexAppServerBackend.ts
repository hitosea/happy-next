/**
 * CodexAppServerBackend - AgentBackend implementation for Codex app-server
 *
 * Communicates with the Codex CLI in app-server mode via JSON-RPC over stdin/stdout.
 * Implements the AgentBackend interface so it can be used interchangeably with AcpBackend.
 *
 * Protocol flow (v2 — thread/turn model, Codex ≥ v0.112.0):
 *   initialize → initialized → thread/start (or thread/resume)
 *   → turn/start → [notifications stream] → turn/completed
 */

import { CodexJsonRpcPeer } from './CodexJsonRpcPeer';
import { CODEX_INITIALIZE_TIMEOUT_MS } from '@/codex/codexRuntime';
import { recordNativeThreadEmpty } from '@/daemon/sessionBinding';
import {
  Methods,
  type InitializeParams,
  type InitializeResponse,
  type ThreadStartParams,
  type ThreadStartResponse,
  type ThreadResumeParams,
  type ThreadResumeResponse,
  type ThreadForkParams,
  type ThreadForkResponse,
  type ThreadInjectItemsParams,
  type ThreadUnsubscribeParams,
  type TurnStartParams,
  type TurnStartResponse,
  type TurnInterruptParams,
  type TurnSteerParams,
  type UserInput,
  type ApplyPatchApprovalParams,
  type ExecCommandApprovalParams,
  type CommandExecutionApprovalParams,
  type FileChangeApprovalParams,
  type ToolRequestUserInputParams,
  type PermissionsRequestApprovalParams,
  type V2ApprovalDecision,
  type ReviewDecision,
  type ApprovalPolicy,
  type ApprovalsReviewer,
  type SandboxMode,
  type ThreadTokenUsage,
  type ReviewStartParams,
  type ReviewTarget,
  type SleepThreadItem,
  type ReviewModeThreadItem,
  type PlanThreadItem,
  type ImageGenerationThreadItem,
  type HookRunSummary,
  type GuardianApprovalReviewAction,
  type RateLimitSnapshot,
  type GetAccountParams,
  type GetAccountResponse,
  type GetAccountRateLimitsParams,
  type GetAccountRateLimitsResponse,
  type ThreadCompactStartParams,
  type ThreadGoalSetParams,
  type ThreadGoalGetParams,
  type ThreadGoalGetResponse,
  type ThreadGoalClearParams,
  type ThreadGoalStatus,
} from './types';
import type {
  AgentBackend,
  AgentMessage,
  AgentMessageHandler,
  McpServerConfig,
  SessionId,
  SendPromptOptions,
  StartSessionResult,
} from '@/agent/core';
import { logger } from '@/ui/logger';
import { HAPPY_TOOLS_APPROVED_WITHOUT_ASKING } from '@/agent/mcp/happyToolsApproved';
import { splitFastModeSuffix } from 'happy-wire';
import { buildCodexSideConversationInjectItems } from '@/codex/codexSideQuestion';

// ─── Options ────────────────────────────────────────────────────

export interface CodexPermissionHandler {
  handleToolCall(
    toolCallId: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<{ decision: string; reason?: string; answers?: Record<string, string>; execpolicyAmendment?: string[] }>;
}

export interface CodexAppServerBackendOptions {
  /** Working directory for the Codex session */
  cwd: string;
  /** Executable command (e.g. 'npx') */
  command: string;
  /** Arguments for the command (e.g. ['-y', '@openai/codex@<version>', 'app-server']) */
  args?: string[];
  /** Environment variables passed to the spawned process */
  env?: Record<string, string>;
  /** Optional model override */
  model?: string | null;
  /** Optional approval policy */
  approvalPolicy?: ApprovalPolicy | null;
  /** Who reviews approval requests: the user or Codex's reviewer subagent */
  approvalsReviewer?: ApprovalsReviewer | null;
  /** Optional sandbox mode */
  sandbox?: SandboxMode | null;
  /** Optional abort signal */
  signal?: AbortSignal;
  /** Optional reasoning effort */
  reasoningEffort?: string | null;
  /** Optional base instructions */
  baseInstructions?: string | null;
  /** Optional permission handler for tool call approvals */
  permissionHandler?: CodexPermissionHandler;
  /** Optional MCP servers configuration */
  mcpServers?: Record<string, McpServerConfig>;
  /** Optional resume file path for session restoration */
  resumeFile?: string | null;
  /** Optional thread ID for resuming a specific thread */
  resumeThreadId?: string | null;
}

// ─── Model Resolution ──────────────────────────────────────────

/** Strip `-fast` suffix from model name and extract service tier. */
export function resolveModel(model: string | null | undefined): { model: string | null; isFast: boolean } {
  if (!model) return { model: null, isFast: false };
  const { mode, fast } = splitFastModeSuffix(model);
  return { model: mode, isFast: fast };
}

// Event types that indicate real turn progress and should reset idle timeout.
const TURN_PROGRESS_NOTIFICATIONS = new Set<string>([
  Methods.NOTIFY_TURN_STARTED,
  Methods.NOTIFY_ITEM_STARTED,
  Methods.NOTIFY_ITEM_COMPLETED,
  Methods.NOTIFY_AGENT_MESSAGE_DELTA,
  Methods.NOTIFY_COMMAND_OUTPUT_DELTA,
  Methods.NOTIFY_FILE_CHANGE_DELTA,
  Methods.NOTIFY_REASONING_DELTA,
  Methods.NOTIFY_REASONING_SUMMARY_DELTA,
  Methods.NOTIFY_TURN_DIFF,
  Methods.NOTIFY_TURN_PLAN,
  Methods.NOTIFY_PLAN_DELTA,
  Methods.NOTIFY_MCP_PROGRESS,
  Methods.NOTIFY_THREAD_COMPACTED,
]);

interface PendingApproval {
  jsonRpcId: number | string;
  callId: string;
  protocol: 'legacy' | 'v2';
}

type ApprovalParams = Record<string, unknown>;
type StructuredDeniedReviewDecision = { denied: { rejection: string } };
type LegacyApprovalResponseDecision = ReviewDecision | StructuredDeniedReviewDecision;

const STRUCTURED_LEGACY_DENIAL_VERSION = [0, 145, 0] as const;

function supportsStructuredLegacyDenials(userAgent: string): boolean {
  const match = userAgent.match(/\/(\d+)\.(\d+)\.(\d+)(?:\b|[-+])/);
  if (!match) return false;

  const version = [Number(match[1]), Number(match[2]), Number(match[3])] as const;
  for (let i = 0; i < STRUCTURED_LEGACY_DENIAL_VERSION.length; i++) {
    if (version[i] !== STRUCTURED_LEGACY_DENIAL_VERSION[i]) {
      return version[i] > STRUCTURED_LEGACY_DENIAL_VERSION[i];
    }
  }
  return true;
}

// Happy's own server asks for its tools like any other (`prompt`), except the ones that never
// ask, which Codex runs without an elicitation. Trusting the whole server let orchestrator_exec
// and _transfer run unasked. User-added MCPs (HAPPY_EXTRA_MCP_SERVERS) keep Codex's default.
const HAPPY_MCP_SERVER_CONFIG = {
  default_tools_approval_mode: 'prompt',
  tools: Object.fromEntries(HAPPY_TOOLS_APPROVED_WITHOUT_ASKING.map(tool => [tool, { approval_mode: 'approve' }])),
};

const buildMcpToolName = (server: string, tool: string) => `mcp:${server}:${tool}`;

/** Warn once a quota window is this full, and re-arm only after it drops below the lower bound. */
const RATE_LIMIT_WARN_PERCENT = 90;
const RATE_LIMIT_REARM_PERCENT = 80;

interface ElicitationMeta {
  approvalKind: unknown;
  serverName: string;
  /** The tool's own name, read from the message; falls back to its display title. */
  toolName: string;
  toolParams: Record<string, unknown>;
}

// Codex 0.121 puts `_meta` at the top level of the elicitation params; older
// documented shapes nested it under `request.meta` / `request._meta`. Check all four.
// `_meta` names the tool only by its display title ('Change Chat Title'); the message,
// 'Allow the happy MCP server to run tool "change_title"?', carries the name the
// permission handler's never-ask list matches.
function parseElicitationMeta(params: unknown): ElicitationMeta {
  const p = (params ?? {}) as Record<string, unknown>;
  const nestedRequest = (p.request ?? {}) as Record<string, unknown>;
  const meta = (p._meta ?? p.meta ?? nestedRequest._meta ?? nestedRequest.meta ?? {}) as Record<string, unknown>;
  const serverName = typeof p.serverName === 'string'
    ? p.serverName
    : (typeof meta.connector_name === 'string' ? meta.connector_name : '');
  const message = String(p.message ?? nestedRequest.message ?? '');
  return {
    approvalKind: meta.codex_approval_kind,
    serverName,
    toolName: message.match(/to run tool "([^"]+)"/)?.[1] ?? (typeof meta.tool_title === 'string' ? meta.tool_title : ''),
    toolParams: (meta.tool_params ?? {}) as Record<string, unknown>,
  };
}

// ─── Backend ─────────────────────────────────────────────────

/** One line naming the action an auto-review judged, for the notice that reports its decision. */
function describeReviewAction(action: GuardianApprovalReviewAction | undefined): string | null {
  if (!action || typeof action !== 'object') return null;
  const a = action as Record<string, any>;
  switch (a.type) {
    case 'command':
      return typeof a.command === 'string' ? a.command : 'command';
    case 'execve': {
      const argv = Array.isArray(a.argv) ? a.argv.map(String) : [];
      return [a.program, ...argv.slice(1)].filter(Boolean).join(' ') || 'execve';
    }
    case 'writeStdin':
      return `stdin for process ${a.processId ?? 'unknown'}`;
    case 'applyPatch':
      return Array.isArray(a.files) && a.files.length > 0 ? `patch touching ${a.files.length} file(s)` : 'patch';
    case 'networkAccess':
      return `${a.protocol ?? 'network'} ${a.host ?? 'unknown'}:${a.port ?? ''}`;
    case 'mcpToolCall':
      return `${a.server ?? 'MCP'} tool ${a.toolName ?? 'unknown'}`;
    case 'requestPermissions':
      return 'permission request';
    default:
      return null;
  }
}

export class CodexAppServerBackend implements AgentBackend {
  private peer: CodexJsonRpcPeer;
  private listeners: AgentMessageHandler[] = [];
  private threadId: string | null = null;
  private currentTurnId: string | null = null;
  /** The turn running now, which messages can be steered into; null between turns */
  private runningTurnId: string | null = null;
  /** Ids of the messages steered into the running turn that the agent has not taken in yet */
  private unreadSteers = new Set<string>();
  /** Sleep items that already emitted their tool call, so a completed-only event still pairs */
  private openedSleeps = new Set<string>();
  /** Hook runs that already emitted their tool call; a hook may outlive the turn, so this is not cleared */
  private openedHooks = new Set<string>();
  /** Latest account quota snapshot, merged from sparse updates */
  private rateLimitSnapshot: RateLimitSnapshot = {};
  /** Quota warnings already shown; crossing back under the re-arm threshold clears one */
  private rateLimitAlerts = new Set<string>();
  private sessionId: string | null = null;
  private pendingApprovals = new Map<string, PendingApproval>();
  private feedbackQueue: string[] = [];
  private disposed = false;
  private structuredLegacyDenials = false;

  // Resolvers for waitForResponseComplete()
  private turnCompleteResolve: (() => void) | null = null;
  private turnCompletePromise: Promise<void> | null = null;
  private turnCompletionError: Error | null = null;
  private turnStartedAt = 0;
  private turnLastProgressAt = 0;
  private turnLastProgressEvent: string | null = null;
  /** True while a manual thread/compact/start request is waiting for completion */
  private awaitingCompactCompletion = false;
  /** True once the compaction turn emitted turn/started, so turn/completed owns completion */
  private compactTurnStarted = false;
  /** Deduplicates item/completed(contextCompaction) and deprecated thread/compacted in one compaction */
  private compactionCompletedInTurn = false;
  private lastCompactedTurnId: string | null = null;
  /** Active in-memory ephemeral side thread forked from `this.threadId` for native `/side` (`/btw`). */
  private sideThreadId: string | null = null;
  private sideThreadSourceId: string | null = null;
  /** Recently closed side threads so late notifications/requests never leak to main thread. */
  private closedSideThreadIds = new Set<string>();
  /** Recently cancelled side turn IDs whose delayed notifications must not pollute or cancel a new turn. */
  private ignoredSideTurnIds = new Set<string>();
  /** Serializes side-question lifecycle operations (cancel / close) against new asks. */
  private pendingSideOp: Promise<void> | null = null;
  /** Monotonic counter incremented on closeSideQuestion() so an in-flight fork cannot resurrect a closed side thread. */
  private sideCloseGeneration = 0;
  private activeSideTurn: {
    turnId: string | null;
    text: string;
    cancelled: boolean;
    onStarted?: () => void;
    onApiRetry?: (info?: { attempt?: number; maxRetries?: number; retryDelayMs?: number; error?: string }) => void;
    onDelta?: (delta: string) => void;
    resolve: (result: { response: string; cancelled: boolean }) => void;
    reject: (error: Error) => void;
  } | null = null;

  constructor(private readonly options: CodexAppServerBackendOptions) {
    this.peer = new CodexJsonRpcPeer();
  }

  // ─── AgentBackend Interface ─────────────────────────────────

  async startSession(initialPrompt?: string): Promise<StartSessionResult> {
    // 1. Spawn the app-server process
    const command = this.options.command;
    const args = this.options.args ?? ['app-server'];

    await this.peer.spawn(command, args, {
      cwd: this.options.cwd,
      env: this.options.env,
      signal: this.options.signal,
    });

    // 2. Register handlers before initialize (events may arrive early)
    this.peer.onNotification((method, params) => this.handleNotification(method, params));
    this.peer.onServerRequest((method, params, id) => this.handleServerRequest(method, params, id));
    this.peer.onClose(() => {
      this.awaitingCompactCompletion = false;
      this.compactTurnStarted = false;
      this.compactionCompletedInTurn = false;
      this.lastCompactedTurnId = null;
      this.failActiveSideTurn(new Error('Codex app-server closed before side question completed'));
      if (this.sideThreadId) {
        this.rememberClosedSideThreadId(this.sideThreadId);
      }
      this.sideThreadId = null;
      this.sideThreadSourceId = null;
      this.ignoredSideTurnIds.clear();
      if (!this.turnCompleteResolve) {
        return;
      }
      if (this.disposed) {
        this.resolveTurnComplete();
      } else {
        this.resolveTurnComplete(new Error('Codex app-server closed before turn completed'));
      }
    });

    // 3. Initialize handshake
    const initializeResult = await this.peer.request<InitializeResponse>(Methods.INITIALIZE, {
      clientInfo: {
        name: 'happy-codex-backend',
        version: '0.14.0',
      },
      capabilities: { experimentalApi: true },
    } satisfies InitializeParams, CODEX_INITIALIZE_TIMEOUT_MS);
    this.structuredLegacyDenials = supportsStructuredLegacyDenials(initializeResult.userAgent ?? '');

    this.peer.notify(Methods.INITIALIZED);

    // 4. Create or resume thread
    let threadId: string;

    if (this.options.resumeThreadId || this.options.resumeFile) {
      const resumeParams: ThreadResumeParams = {
        threadId: this.options.resumeThreadId ?? 'resume-via-path',
        ...this.buildThreadParams(),
        ...(this.options.resumeFile ? { path: this.options.resumeFile } : {}),
      };
      const resumeResult = await this.peer.request<ThreadResumeResponse>(
        Methods.THREAD_RESUME,
        resumeParams
      );
      threadId = resumeResult.thread.id;
      recordNativeThreadEmpty(threadId, false);
      this.handleSessionConfigured({
        sessionId: threadId,
        model: resumeResult.model,
        reasoningEffort: resumeResult.reasoningEffort,
      });
    } else {
      const newResult = await this.peer.request<ThreadStartResponse>(
        Methods.THREAD_START,
        this.buildThreadParams()
      );
      threadId = newResult.thread.id;
      recordNativeThreadEmpty(threadId, true);
      logger.info(`[CodexBackend] New thread: id=${threadId}, model=${newResult.model}`);
      this.handleSessionConfigured({
        sessionId: threadId,
        model: newResult.model,
        reasoningEffort: newResult.reasoningEffort,
      });
    }

    this.threadId = threadId;
    this.sessionId = threadId;

    // 5. Send initial prompt if provided
    if (initialPrompt) {
      this.resetTurnComplete();
      await this.doSendMessage(initialPrompt);
    }

    return { sessionId: threadId };
  }

  async sendPrompt(_sessionId: SessionId, prompt: string, options?: SendPromptOptions): Promise<void> {
    if (!this.threadId) {
      throw new Error('CodexAppServerBackend: no active thread');
    }

    // Flush feedback queue (denied approval reasons from previous turn)
    await this.flushFeedbackQueue();

    // Reset turn-complete promise for the new turn
    this.resetTurnComplete();

    await this.doSendMessage(prompt, options);
  }

  // Returns true if the turn/interrupt was acked, so callers can keep the backend
  // warm on success and only tear it down on failure/timeout.
  async cancel(_sessionId: SessionId): Promise<boolean> {
    if (!this.threadId || !this.peer.isAlive) return false;

    try {
      // 3s ack window over the local stdin/stdout pipe (not network), aligned with
      // the Claude graceful-interrupt timeout.
      await this.peer.request(Methods.TURN_INTERRUPT, {
        threadId: this.threadId,
        turnId: this.currentTurnId ?? '',
      } satisfies TurnInterruptParams, 3000);
      return true;
    } catch {
      // Interrupt may fail if already completed - ignore
      logger.debug('[CodexBackend] Interrupt failed (process may have already exited)');
      return false;
    }
  }

  /**
   * Hands a message to the running turn without interrupting it. Resolves once Codex has it; the
   * agent takes it in shortly after, reported as a `steer` message, `read`, or `dropped` if the
   * turn ends first. Throws when no turn is running or this one cannot take input (a review, a
   * compaction).
   */
  async steer(clientId: string, prompt: string, options?: SendPromptOptions): Promise<void> {
    if (!this.threadId || !this.runningTurnId) {
      throw new Error('not_running');
    }
    // Listed before the request: the agent may take it in before the response arrives
    this.unreadSteers.add(clientId);
    try {
      await this.peer.request(Methods.TURN_STEER, {
        threadId: this.threadId,
        expectedTurnId: this.runningTurnId,
        input: this.buildInput(prompt, options),
        clientUserMessageId: clientId,
      } satisfies TurnSteerParams);
    } catch (error) {
      this.unreadSteers.delete(clientId);
      throw error;
    }
  }

  onMessage(handler: AgentMessageHandler): void {
    this.listeners.push(handler);
  }

  offMessage(handler: AgentMessageHandler): void {
    const idx = this.listeners.indexOf(handler);
    if (idx >= 0) this.listeners.splice(idx, 1);
  }


  async compactThread(): Promise<void> {
    if (!this.threadId) {
      throw new Error('CodexAppServerBackend: no active thread');
    }
    this.awaitingCompactCompletion = true;
    this.compactTurnStarted = false;
    this.compactionCompletedInTurn = false;
    this.lastCompactedTurnId = null;
    this.resetTurnComplete();
    try {
      recordNativeThreadEmpty(this.threadId, false);
      await this.peer.request(Methods.THREAD_COMPACT_START, {
        threadId: this.threadId,
      } satisfies ThreadCompactStartParams);
    } catch (error) {
      this.awaitingCompactCompletion = false;
      this.compactTurnStarted = false;
      this.clearTurnComplete();
      throw error;
    }
  }

  async startReview(target: ReviewTarget): Promise<void> {
    if (!this.threadId) {
      throw new Error('CodexAppServerBackend: no active thread');
    }
    this.resetTurnComplete();
    recordNativeThreadEmpty(this.threadId, false);
    await this.peer.request(Methods.REVIEW_START, {
      threadId: this.threadId,
      target,
      delivery: 'inline',
    } satisfies ReviewStartParams);
  }

  async getGoal(): Promise<ThreadGoalGetResponse> {
    if (!this.threadId) {
      throw new Error('CodexAppServerBackend: no active thread');
    }
    return await this.peer.request<ThreadGoalGetResponse>(Methods.THREAD_GOAL_GET, {
      threadId: this.threadId,
    } satisfies ThreadGoalGetParams);
  }

  async setGoal(params: { objective?: string | null; status?: ThreadGoalStatus | null; tokenBudget?: number | null }): Promise<void> {
    if (!this.threadId) {
      throw new Error('CodexAppServerBackend: no active thread');
    }
    recordNativeThreadEmpty(this.threadId, false);
    await this.peer.request(Methods.THREAD_GOAL_SET, {
      threadId: this.threadId,
      ...params,
    } satisfies ThreadGoalSetParams);
  }

  async clearGoal(): Promise<void> {
    if (!this.threadId) {
      throw new Error('CodexAppServerBackend: no active thread');
    }
    recordNativeThreadEmpty(this.threadId, false);
    await this.peer.request(Methods.THREAD_GOAL_CLEAR, {
      threadId: this.threadId,
    } satisfies ThreadGoalClearParams);
  }

  /**
   * Sync a session rename back to Codex (`thread/name/set`).
   * Retries briefly if a brand-new thread's rollout file has not yet flushed to disk.
   */
  async renameThread(name: string): Promise<void> {
    if (!this.threadId || !this.peer.isAlive) {
      return;
    }
    const threadId = this.threadId;
    const retryDelays = [50, 200] as const;
    for (const delay of retryDelays) {
      try {
        await this.peer.request(Methods.THREAD_NAME_SET, { threadId, name });
        return;
      } catch (error) {
        if (!(error instanceof Error) || !/\brollout at .+ is empty\b/i.test(error.message)) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
    await this.peer.request(Methods.THREAD_NAME_SET, { threadId, name });
  }

  // ─── Ephemeral Side Conversation (`/side`, alias `/btw`) ─────

  getSideThreadId(): string | null {
    return this.sideThreadId;
  }

  private rememberClosedSideThreadId(threadId: string): void {
    this.closedSideThreadIds.add(threadId);
    while (this.closedSideThreadIds.size > 32) {
      const oldest = this.closedSideThreadIds.values().next().value;
      if (oldest !== undefined) {
        this.closedSideThreadIds.delete(oldest);
      } else {
        break;
      }
    }
  }

  private rememberIgnoredSideTurnId(turnId: string): void {
    this.ignoredSideTurnIds.add(turnId);
    while (this.ignoredSideTurnIds.size > 32) {
      const oldest = this.ignoredSideTurnIds.values().next().value;
      if (oldest !== undefined) {
        this.ignoredSideTurnIds.delete(oldest);
      } else {
        break;
      }
    }
  }

  private runSideLifecycleOp<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.pendingSideOp;
    const run = prev ? prev.then(fn, fn) : (async () => await fn())();
    const tracked = run.then(
      () => undefined,
      () => undefined,
    );
    this.pendingSideOp = tracked;
    void tracked.finally(() => {
      if (this.pendingSideOp === tracked) {
        this.pendingSideOp = null;
      }
    });
    return run;
  }

  private async unsubscribeSideThread(sideThreadId: string): Promise<void> {
    this.rememberClosedSideThreadId(sideThreadId);
    if (!this.peer.isAlive) return;
    try {
      await this.peer.request(Methods.THREAD_UNSUBSCRIBE, {
        threadId: sideThreadId,
      } satisfies ThreadUnsubscribeParams, 3000);
    } catch {
      logger.debug('[CodexBackend] Side thread unsubscribe failed (already closed or exited)');
    }
  }

  private async ensureSideThread(): Promise<string> {
    if (!this.threadId || !this.peer.isAlive) {
      throw new Error('CodexAppServerBackend: no active thread');
    }
    if (this.sideThreadId && this.sideThreadSourceId === this.threadId) {
      return this.sideThreadId;
    }
    if (this.sideThreadId) {
      const staleSideThreadId = this.sideThreadId;
      this.sideThreadId = null;
      this.sideThreadSourceId = null;
      this.ignoredSideTurnIds.clear();
      await this.unsubscribeSideThread(staleSideThreadId);
    }

    const generation = this.sideCloseGeneration;
    const sourceThreadId = this.threadId;
    const forked = await this.peer.request<ThreadForkResponse>(Methods.THREAD_FORK, {
      threadId: sourceThreadId,
      ephemeral: true,
      excludeTurns: true,
      sandbox: 'read-only',
      approvalPolicy: 'never',
    } satisfies ThreadForkParams);
    const sideThreadId = forked.thread.id;

    if (generation !== this.sideCloseGeneration || this.disposed) {
      await this.unsubscribeSideThread(sideThreadId);
      throw new Error('side_question_cancelled');
    }

    try {
      await this.peer.request(Methods.THREAD_INJECT_ITEMS, {
        threadId: sideThreadId,
        items: buildCodexSideConversationInjectItems(),
      } satisfies ThreadInjectItemsParams);
    } catch (error) {
      await this.unsubscribeSideThread(sideThreadId);
      throw error;
    }

    if (generation !== this.sideCloseGeneration || this.disposed) {
      await this.unsubscribeSideThread(sideThreadId);
      throw new Error('side_question_cancelled');
    }

    this.closedSideThreadIds.delete(sideThreadId);
    this.sideThreadId = sideThreadId;
    this.sideThreadSourceId = sourceThreadId;
    return sideThreadId;
  }

  async askSideQuestion(params: {
    question: string;
    signal?: AbortSignal;
    onStarted?: () => void;
    onApiRetry?: (info?: { attempt?: number; maxRetries?: number; retryDelayMs?: number; error?: string }) => void;
    onDelta?: (delta: string) => void;
  }): Promise<{ response: string; cancelled: boolean }> {
    while (this.pendingSideOp) {
      await this.pendingSideOp;
    }
    if (params.signal?.aborted) {
      return { response: '', cancelled: true };
    }
    if (this.activeSideTurn) {
      throw new Error('side_question_busy: a side question is already in progress');
    }

    return new Promise<{ response: string; cancelled: boolean }>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        params.signal?.removeEventListener('abort', onAbort);
      };
      const turnState = {
        turnId: null as string | null,
        text: '',
        cancelled: false,
        onStarted: params.onStarted,
        onApiRetry: params.onApiRetry,
        onDelta: params.onDelta,
        resolve: (result: { response: string; cancelled: boolean }) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (this.activeSideTurn === turnState) {
            this.activeSideTurn = null;
          }
          resolve(result);
        },
        reject: (error: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (this.activeSideTurn === turnState) {
            this.activeSideTurn = null;
          }
          reject(error);
        },
      };

      const onAbort = () => {
        void this.cancelSideQuestion();
      };
      params.signal?.addEventListener('abort', onAbort, { once: true });

      this.activeSideTurn = turnState;

      void this.ensureSideThread().then(
        (sideThreadId) => {
          if (turnState.cancelled || params.signal?.aborted) {
            turnState.resolve({ response: '', cancelled: true });
            return;
          }

          void this.peer.request<TurnStartResponse>(Methods.TURN_START, {
            threadId: sideThreadId,
            input: [{ type: 'text', text: params.question }],
          } satisfies TurnStartParams).then(
            (result) => {
              const startedTurnId = result?.turn?.id ?? null;
              if (startedTurnId && !turnState.turnId) {
                turnState.turnId = startedTurnId;
              }
              if (turnState.cancelled) {
                if (startedTurnId) {
                  this.rememberIgnoredSideTurnId(startedTurnId);
                  void this.interruptSideTurn(sideThreadId, startedTurnId);
                }
                return;
              }
              if (startedTurnId) {
                this.ignoredSideTurnIds.delete(startedTurnId);
              }
            },
            (error) => {
              if (turnState.cancelled) {
                turnState.resolve({ response: '', cancelled: true });
              } else {
                turnState.reject(error instanceof Error ? error : new Error(String(error)));
              }
            },
          );
        },
        (error) => {
          if (turnState.cancelled || params.signal?.aborted) {
            turnState.resolve({ response: '', cancelled: true });
          } else {
            turnState.reject(error instanceof Error ? error : new Error(String(error)));
          }
        },
      );
    });
  }

  private async interruptSideTurn(sideThreadId: string, turnId: string | null): Promise<void> {
    if (!this.peer.isAlive) return;
    try {
      await this.peer.request(Methods.TURN_INTERRUPT, {
        threadId: sideThreadId,
        turnId: turnId ?? '',
      } satisfies TurnInterruptParams, 3000);
    } catch {
      logger.debug('[CodexBackend] Side turn interrupt failed (already finished or exited)');
    }
  }

  private async cancelActiveSideTurn(): Promise<void> {
    const turn = this.activeSideTurn;
    const sideThreadId = this.sideThreadId;
    if (!turn) return;
    turn.cancelled = true;
    if (turn.turnId) {
      this.rememberIgnoredSideTurnId(turn.turnId);
    }
    if (sideThreadId) {
      await this.interruptSideTurn(sideThreadId, turn.turnId);
    }
    turn.resolve({ response: '', cancelled: true });
  }

  async cancelSideQuestion(): Promise<void> {
    return this.runSideLifecycleOp(async () => {
      await this.cancelActiveSideTurn();
    });
  }

  async closeSideQuestion(): Promise<void> {
    this.sideCloseGeneration += 1;
    return this.runSideLifecycleOp(async () => {
      await this.cancelActiveSideTurn();
      const sideThreadId = this.sideThreadId;
      this.sideThreadId = null;
      this.sideThreadSourceId = null;
      this.ignoredSideTurnIds.clear();
      if (sideThreadId) {
        await this.unsubscribeSideThread(sideThreadId);
      }
    });
  }

  private failActiveSideTurn(error: Error): void {
    const turn = this.activeSideTurn;
    if (!turn) return;
    if (turn.cancelled) {
      turn.resolve({ response: '', cancelled: true });
    } else {
      turn.reject(error);
    }
  }

  private handleSideThreadNotification(method: string, p: Record<string, any>): void {
    if (method === Methods.NOTIFY_THREAD_CLOSED) {
      if (this.sideThreadId) {
        this.rememberClosedSideThreadId(this.sideThreadId);
      }
      this.sideThreadId = null;
      this.sideThreadSourceId = null;
      this.ignoredSideTurnIds.clear();
      this.failActiveSideTurn(new Error('Side thread closed unexpectedly'));
      return;
    }

    const notificationTurnId = typeof p.turnId === 'string'
      ? p.turnId
      : (typeof p.turn?.id === 'string' ? p.turn.id : null);

    if (notificationTurnId && this.ignoredSideTurnIds.has(notificationTurnId)) {
      return;
    }

    const turn = this.activeSideTurn;
    if (!turn) {
      return;
    }
    if (notificationTurnId && turn.turnId && notificationTurnId !== turn.turnId) {
      return;
    }

    switch (method) {
      case Methods.NOTIFY_TURN_STARTED:
        if (turn.cancelled) {
          if (notificationTurnId) {
            this.rememberIgnoredSideTurnId(notificationTurnId);
          }
          break;
        }
        if (notificationTurnId && !turn.turnId) {
          turn.turnId = notificationTurnId;
        }
        turn.onStarted?.();
        break;

      case Methods.NOTIFY_AGENT_MESSAGE_DELTA:
        if (!turn.cancelled && typeof p.delta === 'string' && p.delta.length > 0) {
          turn.text += p.delta;
          turn.onDelta?.(p.delta);
        }
        break;

      case Methods.NOTIFY_ITEM_COMPLETED:
        if (!turn.cancelled && p.item?.type === 'agentMessage' && typeof p.item?.text === 'string' && !turn.text) {
          turn.text = p.item.text;
        }
        break;

      case Methods.NOTIFY_TURN_COMPLETED: {
        const status = p.turn?.status;
        if (turn.cancelled || status === 'interrupted') {
          if (notificationTurnId) {
            this.rememberIgnoredSideTurnId(notificationTurnId);
          }
          turn.resolve({ response: '', cancelled: true });
        } else if (status === 'failed') {
          const message = typeof p.turn?.error?.message === 'string'
            ? p.turn.error.message
            : 'Side question failed';
          turn.reject(new Error(message));
        } else {
          turn.resolve({ response: turn.text, cancelled: false });
        }
        break;
      }

      case Methods.NOTIFY_ERROR: {
        if (turn.cancelled) break;
        const message = typeof p.error?.message === 'string' ? p.error.message : 'Codex side question error';
        if (p.willRetry === true) {
          turn.onApiRetry?.({ error: message });
        } else {
          turn.reject(new Error(message));
        }
        break;
      }

      default:
        // Intentionally drop all other ephemeral side-thread notifications so main thread state is untouched.
        break;
    }
  }

  private handleSideThreadServerRequest(method: string, id: number | string): void {
    // Defense in depth: ephemeral side threads are strictly read-only and never prompt the main session.
    switch (method) {
      case Methods.COMMAND_EXECUTION_APPROVAL:
      case Methods.FILE_CHANGE_APPROVAL:
        this.peer.respond(id, { decision: 'decline' satisfies V2ApprovalDecision });
        break;
      case Methods.APPLY_PATCH_APPROVAL:
      case Methods.EXEC_COMMAND_APPROVAL:
        this.peer.respond(id, {
          decision: this.formatLegacyDecision('denied', 'Side conversations are read-only.'),
        });
        break;
      case Methods.TOOL_REQUEST_USER_INPUT:
        this.peer.respond(id, { answers: {} });
        break;
      case Methods.PERMISSIONS_APPROVAL:
        this.peer.respond(id, { permissions: {}, scope: 'turn' });
        break;
      case Methods.MCP_ELICITATION:
        this.peer.respond(id, { action: 'decline' });
        break;
      case Methods.TOOL_CALL:
        this.peer.respond(id, { success: false, contentItems: [] });
        break;
      default:
        this.peer.respond(id, null);
        break;
    }
  }

  async respondToPermission(requestId: string, approved: boolean): Promise<void> {
    const pending = this.pendingApprovals.get(requestId);
    if (!pending) {
      logger.debug(`[CodexBackend] No pending approval for requestId=${requestId}`);
      return;
    }

    this.pendingApprovals.delete(requestId);

    const decision = pending.protocol === 'v2'
      ? (approved ? 'accept' : 'decline') satisfies V2ApprovalDecision
      : this.formatLegacyDecision(approved ? 'approved' : 'denied');

    // Send the response back to Codex
    this.peer.respond(pending.jsonRpcId, { decision });

    // Emit permission-response for UI
    this.emit({ type: 'permission-response', id: requestId, approved });
  }

  async waitForResponseComplete(timeoutMs?: number): Promise<void> {
    if (!this.turnCompletePromise) return;

    let timer: ReturnType<typeof setInterval> | undefined;
    const timeout = timeoutMs
      ? new Promise<void>(() => {
          const idleThreshold = Math.min(timeoutMs / 2, 120_000);
          timer = setInterval(() => {
            const now = Date.now();
            const elapsed = now - this.turnStartedAt;
            const idleMs = now - this.turnLastProgressAt;

            // Hard timeout
            if (elapsed > timeoutMs) {
              clearInterval(timer);
              this.resolveTurnComplete(
                new Error(`Codex turn timed out after ${(elapsed / 1000).toFixed(0)}s`)
              );
              return;
            }

            // Idle timeout (no progress events for too long)
            if (idleMs > idleThreshold) {
              clearInterval(timer);
              this.resolveTurnComplete(
                new Error(`Codex turn idle for ${(idleMs / 1000).toFixed(0)}s (last event: ${this.turnLastProgressEvent})`)
              );
            }
          }, 5_000);
        })
      : undefined;

    try {
      await Promise.race([this.turnCompletePromise!, timeout].filter(Boolean));
      if (this.turnCompletionError) {
        throw this.turnCompletionError;
      }
    } finally {
      if (timer) clearInterval(timer);
    }
  }

  /** Read the active Codex account state via official `account/read` JSON-RPC. */
  async readAccount(
    params: GetAccountParams = { refreshToken: false },
    timeoutMs: number = 10_000,
  ): Promise<GetAccountResponse> {
    if (!this.peer.isAlive) {
      throw new Error('Codex app-server is not running');
    }
    return this.peer.request<GetAccountResponse>(Methods.ACCOUNT_READ, params, timeoutMs);
  }

  /**
   * Read account rate limits via official `account/rateLimits/read` JSON-RPC and merge the primary
   * snapshot into our live cache so push updates and active reads stay consistent.
   */
  async readAccountRateLimits(
    params?: GetAccountRateLimitsParams,
    timeoutMs: number = 10_000,
  ): Promise<GetAccountRateLimitsResponse> {
    if (!this.peer.isAlive) {
      throw new Error('Codex app-server is not running');
    }
    const requestParams: GetAccountRateLimitsParams = {
      ...(this.threadId ? { threadId: this.threadId } : {}),
      ...params,
    };
    const response = await this.peer.request<GetAccountRateLimitsResponse>(
      Methods.ACCOUNT_RATE_LIMITS_READ,
      requestParams,
      timeoutMs,
    );
    if (response?.rateLimits) {
      this.mergeRateLimitSnapshot(response.rateLimits);
    }
    return response;
  }

  /** Returns the latest merged `account/rateLimits/updated` snapshot, or null if none observed yet. */
  getCachedRateLimitSnapshot(): RateLimitSnapshot | null {
    const snap = this.rateLimitSnapshot;
    const hasData = Boolean(
      snap.primary ||
      snap.secondary ||
      snap.credits ||
      snap.individualLimit ||
      snap.planType ||
      snap.rateLimitReachedType ||
      snap.spendControlReached !== undefined
    );
    return hasData ? { ...snap } : null;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;

    // Tear down any ephemeral side thread before closing the app-server peer.
    await this.closeSideQuestion();

    // Reject all pending approvals
    for (const [, pending] of this.pendingApprovals) {
      const decision = pending.protocol === 'v2'
        ? 'cancel' satisfies V2ApprovalDecision
        : 'abort' satisfies ReviewDecision;
      this.peer.respond(pending.jsonRpcId, { decision });
    }
    this.pendingApprovals.clear();

    // Resolve any waitForResponseComplete
    this.awaitingCompactCompletion = false;
    this.compactTurnStarted = false;
    this.compactionCompletedInTurn = false;
    this.lastCompactedTurnId = null;
    this.endRunningTurn();
    this.resolveTurnComplete();

    await this.peer.close();
  }

  // ─── Thread Params ────────────────────────────────────────────

  private buildThreadParams(): ThreadStartParams {
    const params: ThreadStartParams = {
      cwd: this.options.cwd,
    };

    const { model: resolvedModel, isFast } = resolveModel(this.options.model);
    if (resolvedModel) params.model = resolvedModel;
    if (this.options.approvalPolicy) params.approvalPolicy = this.options.approvalPolicy;
    if (this.options.approvalsReviewer) params.approvalsReviewer = this.options.approvalsReviewer;
    if (this.options.sandbox) params.sandbox = this.options.sandbox;
    if (this.options.baseInstructions) params.baseInstructions = this.options.baseInstructions;

    // Fast mode: use serviceTier directly
    if (isFast) {
      params.serviceTier = 'fast';
    }

    // Build config overrides (MCP servers + reasoning effort)
    const config: Record<string, unknown> = {};
    if (this.options.mcpServers && Object.keys(this.options.mcpServers).length > 0) {
      // Approval modes are lowercase since Codex 0.125 (`approve`, not `Approve`).
      const mcpServers: Record<string, unknown> = {};
      for (const [name, cfg] of Object.entries(this.options.mcpServers)) {
        mcpServers[name] = name === 'happy' ? { ...cfg, ...HAPPY_MCP_SERVER_CONFIG } : cfg;
      }
      config.mcp_servers = mcpServers;
    }
    if (this.options.reasoningEffort) {
      config.model_reasoning_effort = this.options.reasoningEffort;
    }
    if (Object.keys(config).length > 0) {
      params.config = config;
    }

    return params;
  }

  // ─── Message Sending ──────────────────────────────────────────

  private buildInput(prompt: string, options?: SendPromptOptions): UserInput[] {
    const input: UserInput[] = [];

    // Add images if present
    if (options?.images?.length) {
      for (const img of options.images) {
        input.push({
          type: 'image',
          url: `data:${img.mimeType};base64,${img.data}`,
        });
      }
    }

    // Add text
    input.push({
      type: 'text',
      text: prompt,
    });
    return input;
  }

  private async doSendMessage(prompt: string, options?: SendPromptOptions): Promise<void> {
    if (!this.threadId) return;

    const input = this.buildInput(prompt, options);
    recordNativeThreadEmpty(this.threadId, false);
    const result = await this.peer.request<TurnStartResponse>(Methods.TURN_START, {
      threadId: this.threadId,
      input,
    } satisfies TurnStartParams);

    // Track the current turn ID for interrupts
    this.currentTurnId = result.turn.id;
  }

  private async flushFeedbackQueue(): Promise<void> {
    while (this.feedbackQueue.length > 0) {
      const feedback = this.feedbackQueue.shift()!;
      await this.doSendMessage(`User feedback: ${feedback}`);
    }
  }

  // ─── Turn Complete ──────────────────────────────────────────

  private resetTurnComplete(): void {
    const now = Date.now();
    this.turnStartedAt = now;
    this.turnLastProgressAt = now;
    this.turnLastProgressEvent = Methods.NOTIFY_TURN_STARTED;
    this.turnCompletionError = null;
    this.turnCompletePromise = new Promise<void>((resolve) => {
      this.turnCompleteResolve = resolve;
    });
  }

  private resolveTurnComplete(error?: Error): void {
    if (!this.turnCompleteResolve) return;
    this.turnCompletionError = error ?? null;
    const resolve = this.turnCompleteResolve;
    this.turnCompleteResolve = null;
    resolve();
  }

  private clearTurnComplete(): void {
    this.turnCompleteResolve = null;
    this.turnCompletePromise = null;
    this.turnCompletionError = null;
  }

  private markTurnProgress(notificationMethod: string): void {
    if (!this.turnCompleteResolve) return;
    this.turnLastProgressAt = Date.now();
    this.turnLastProgressEvent = notificationMethod;
  }

  // ─── Emit ───────────────────────────────────────────────────

  private emit(msg: AgentMessage): void {
    for (const handler of this.listeners) {
      try {
        handler(msg);
      } catch (err) {
        logger.debug(`[CodexBackend] Message handler error: ${err}`);
      }
    }
  }

  // ─── Notification Handler (v2 — individual methods) ─────────

  private handleNotification(method: string, params: unknown): void {
    const p = (params ?? {}) as Record<string, any>;
    const notificationThreadId = typeof p.threadId === 'string'
      ? p.threadId
      : (typeof p.thread?.id === 'string'
        ? p.thread.id
        : (typeof p.conversationId === 'string' ? p.conversationId : null));

    // Strictly isolate ephemeral side-thread notifications from main thread state & listeners.
    if (this.sideThreadId && notificationThreadId === this.sideThreadId) {
      this.handleSideThreadNotification(method, p);
      return;
    }

    // Never let notifications from closed side threads or any non-active thread fall through
    // to main thread handlers (e.g. `thread/closed` from an unsubscribed ephemeral side thread).
    if (
      notificationThreadId !== null
      && (
        this.closedSideThreadIds.has(notificationThreadId)
        || (this.threadId !== null && notificationThreadId !== this.threadId)
      )
    ) {
      logger.debug(`[CodexBackend] Dropping notification for non-main thread ${notificationThreadId}: ${method}`);
      return;
    }

    if (TURN_PROGRESS_NOTIFICATIONS.has(method)) {
      this.markTurnProgress(method);
    }

    switch (method) {
      // ── Agent message streaming ──
      case Methods.NOTIFY_AGENT_MESSAGE_DELTA:
        this.emit({ type: 'model-output', textDelta: p.delta });
        break;

      // ── Reasoning streaming ──
      case Methods.NOTIFY_REASONING_DELTA:
        this.emit({ type: 'event', name: 'reasoning_delta', payload: { delta: p.delta } });
        break;

      case Methods.NOTIFY_REASONING_SUMMARY_DELTA:
        this.emit({ type: 'event', name: 'reasoning_delta', payload: { delta: p.delta } });
        break;

      case Methods.NOTIFY_REASONING_SUMMARY_ADDED:
        this.emit({ type: 'event', name: 'reasoning_section_break', payload: p });
        break;

      // ── Command output streaming ──
      case Methods.NOTIFY_COMMAND_OUTPUT_DELTA:
        this.emit({ type: 'terminal-output', data: p.delta });
        break;

      // ── File change diff streaming ──
      case Methods.NOTIFY_FILE_CHANGE_DELTA:
        // File diffs streamed as they're generated
        break;

      // ── Item lifecycle ──
      case Methods.NOTIFY_ITEM_STARTED:
        this.handleItemStarted(p.item);
        break;

      case Methods.NOTIFY_ITEM_COMPLETED:
        this.handleItemCompleted(p.item, typeof p.turnId === 'string' ? p.turnId : null);
        break;

      // ── Turn lifecycle ──
      case Methods.NOTIFY_TURN_STARTED:
        this.runningTurnId = p.turn?.id ?? null;
        if (p.turn?.id) {
          this.currentTurnId = p.turn.id;
        }
        if (this.awaitingCompactCompletion) {
          this.compactTurnStarted = true;
        }
        this.compactionCompletedInTurn = false;
        this.emit({ type: 'status', status: 'running' });
        break;

      case Methods.NOTIFY_TURN_COMPLETED:
        this.handleTurnCompleted(p.turn);
        break;

      // ── Turn diff ──
      case Methods.NOTIFY_TURN_DIFF:
        this.emit({ type: 'event', name: 'turn_diff', payload: { unified_diff: p.diff } });
        break;

      // ── Plan updates ──
      case Methods.NOTIFY_TURN_PLAN:
        this.emit({ type: 'event', name: 'plan_update', payload: p });
        break;

      case Methods.NOTIFY_PLAN_DELTA:
        // Plan deltas streamed — can be accumulated by the consumer
        break;

      // ── Thread lifecycle ──
      case Methods.NOTIFY_THREAD_STARTED:
        // Thread created — already handled in startSession
        break;

      case Methods.NOTIFY_THREAD_STATUS_CHANGED:
        // Thread status update (idle, active, etc.)
        break;

      case Methods.NOTIFY_THREAD_CLOSED:
        this.awaitingCompactCompletion = false;
        this.compactTurnStarted = false;
        this.compactionCompletedInTurn = false;
        this.endRunningTurn();
        this.emit({ type: 'status', status: 'stopped' });
        this.resolveTurnComplete();
        break;

      // ── Thread metadata ──
      case Methods.NOTIFY_THREAD_NAME_UPDATED: {
        const name = typeof p.threadName === 'string' ? p.threadName.trim() : '';
        if (name) {
          this.emit({ type: 'event', name: 'thread_name_updated', payload: { name } });
        }
        break;
      }

      case Methods.NOTIFY_THREAD_SETTINGS_UPDATED:
        if (p.threadSettings) {
          this.emit({
            type: 'event',
            name: 'thread_settings_updated',
            payload: { model: p.threadSettings.model, effort: p.threadSettings.effort },
          });
        }
        break;

      // ── Token usage ──
      case Methods.NOTIFY_THREAD_TOKEN_USAGE:
        this.handleTokenUsage(p.tokenUsage);
        break;

      case Methods.NOTIFY_THREAD_COMPACTED: {
        const compactedTurnId = typeof p.turnId === 'string' ? p.turnId : null;
        const alreadyReported = this.compactionCompletedInTurn
          || (compactedTurnId !== null && compactedTurnId === this.lastCompactedTurnId);
        if (!alreadyReported) {
          this.compactionCompletedInTurn = true;
          this.lastCompactedTurnId = compactedTurnId ?? this.runningTurnId;
          this.emit({ type: 'event', name: 'context_compacted', payload: p });
        }
        if (this.awaitingCompactCompletion && !this.compactTurnStarted) {
          this.awaitingCompactCompletion = false;
          this.resolveTurnComplete();
        }
        break;
      }

      case Methods.NOTIFY_THREAD_GOAL_UPDATED:
        this.emit({ type: 'event', name: 'goal_updated', payload: p });
        break;

      case Methods.NOTIFY_THREAD_GOAL_CLEARED:
        this.emit({ type: 'event', name: 'goal_cleared', payload: p });
        break;

      // ── Hooks ──
      case Methods.NOTIFY_HOOK_STARTED:
      case Methods.NOTIFY_HOOK_COMPLETED: {
        const run = p.run as HookRunSummary | undefined;
        if (!run?.id) break;
        // A completed-only run still gets a call to pair with, so the step renders.
        if (!this.openedHooks.delete(run.id)) {
          this.openedHooks.add(run.id);
          this.emit({
            type: 'tool-call',
            toolName: 'Hook',
            callId: run.id,
            args: { event: run.eventName, handler: run.handlerType, mode: run.executionMode },
          });
        }
        if (method === Methods.NOTIFY_HOOK_COMPLETED) {
          this.emit({
            type: 'tool-result',
            toolName: 'Hook',
            callId: run.id,
            result: {
              status: run.status,
              ...(typeof run.durationMs === 'number' ? { duration_ms: run.durationMs } : {}),
              ...(run.statusMessage ? { message: run.statusMessage } : {}),
              ...(Array.isArray(run.entries) && run.entries.length > 0 ? { entries: run.entries } : {}),
            },
          });
        }
        break;
      }

      // ── Approval auto-review ("Approve for me") ──
      case Methods.NOTIFY_AUTO_REVIEW_STARTED:
        // The review trail ends in a completed decision; the start alone is noise.
        logger.debug(`[CodexBackend] Auto-review started: ${p.reviewId}`);
        break;

      case Methods.NOTIFY_AUTO_REVIEW_COMPLETED: {
        const review = (p.review ?? {}) as Record<string, any>;
        const status = typeof review.status === 'string' ? review.status : null;
        const riskLevel = typeof review.riskLevel === 'string' ? review.riskLevel : null;
        // Approvals at low/medium risk are the ordinary path; the ones worth telling the reader about
        // are the refusals and the high-risk approvals.
        const risky = riskLevel === 'high' || riskLevel === 'critical';
        if (status && (status !== 'approved' || risky)) {
          this.emit({
            type: 'event',
            name: 'auto_review',
            payload: {
              phase: 'completed',
              status,
              riskLevel,
              rationale: typeof review.rationale === 'string' ? review.rationale : null,
              action: describeReviewAction(p.action as GuardianApprovalReviewAction | undefined),
            },
          });
        }
        break;
      }

      case Methods.NOTIFY_STRICT_REVIEW_REQUIRED:
        this.emit({ type: 'event', name: 'auto_review', payload: { phase: 'strict' } });
        break;

      // ── Account quota ──
      case Methods.NOTIFY_ACCOUNT_RATE_LIMITS:
        this.handleRateLimits(p.rateLimits);
        break;

      // ── Errors ──
      case Methods.NOTIFY_ERROR:
        this.handleErrorNotification(p);
        break;

      // ── Warnings ──
      case Methods.NOTIFY_WARNING:
      case Methods.NOTIFY_GUARDIAN_WARNING: {
        const message = typeof p.message === 'string' ? p.message.trim() : '';
        if (message) {
          this.emit({
            type: 'event',
            name: 'warning',
            payload: {
              message,
              kind: method === Methods.NOTIFY_GUARDIAN_WARNING ? 'guardian' : 'warning',
            },
          });
        }
        break;
      }

      // ── MCP progress ──
      case Methods.NOTIFY_MCP_PROGRESS:
        // MCP tool call progress — informational
        break;

      // ── Deprecation & config warnings ──
      case Methods.NOTIFY_DEPRECATION:
      case Methods.NOTIFY_CONFIG_WARNING:
        logger.debug(`[CodexBackend] ${method}: ${JSON.stringify(p)}`);
        break;

      default:
        logger.debug(`[CodexBackend] Unhandled notification: ${method}`);
        break;
    }
  }

  private mergeRateLimitSnapshot(next: RateLimitSnapshot): RateLimitSnapshot {
    const merged: RateLimitSnapshot = { ...this.rateLimitSnapshot };

    for (const key of ['limitId', 'limitName', 'normalModelSlug', 'planType'] as const) {
      const value = next[key];
      if (value !== undefined && value !== null) merged[key] = value;
    }
    // A missing window or credit balance means "unavailable in this update", not "cleared".
    for (const key of ['primary', 'secondary', 'credits', 'individualLimit'] as const) {
      const value = next[key];
      if (value !== undefined && value !== null) (merged as any)[key] = value;
    }
    // These two are real state; null ends the condition.
    if (next.rateLimitReachedType !== undefined) merged.rateLimitReachedType = next.rateLimitReachedType;
    if (next.spendControlReached !== undefined) merged.spendControlReached = next.spendControlReached;

    this.rateLimitSnapshot = merged;
    return merged;
  }

  /**
   * Merge a sparse quota update, then report only the crossings the reader has not seen. Quota
   * updates carry no thread, so the warning goes to the session the Codex process serves.
   */
  private handleRateLimits(update: unknown): void {
    if (!update || typeof update !== 'object') return;
    const merged = this.mergeRateLimitSnapshot(update as RateLimitSnapshot);
    this.reportRateLimits(merged);
  }

  private reportRateLimits(snapshot: RateLimitSnapshot): void {
    const claim = (key: string): boolean => {
      if (this.rateLimitAlerts.has(key)) return false;
      this.rateLimitAlerts.add(key);
      return true;
    };
    const release = (key: string) => {
      this.rateLimitAlerts.delete(key);
    };

    const windows = [['primary', snapshot.primary], ['secondary', snapshot.secondary]] as const;
    for (const [window, limit] of windows) {
      if (!limit || typeof limit.usedPercent !== 'number') {
        if (!limit) release(window);
        continue;
      }
      if (limit.usedPercent >= RATE_LIMIT_WARN_PERCENT) {
        if (claim(window)) {
          this.emit({
            type: 'event',
            name: 'rate_limit',
            payload: {
              kind: 'window',
              window,
              usedPercent: limit.usedPercent,
              windowDurationMins: limit.windowDurationMins ?? null,
              resetsAt: limit.resetsAt ?? null,
              limitName: snapshot.limitName ?? null,
              planType: snapshot.planType ?? null,
            },
          });
        }
      } else if (limit.usedPercent < RATE_LIMIT_REARM_PERCENT) {
        release(window);
      }
    }

    const reached = snapshot.rateLimitReachedType ?? null;
    if (reached) {
      if (claim(`reached:${reached}`)) {
        this.emit({ type: 'event', name: 'rate_limit', payload: { kind: 'reached', reachedType: reached } });
      }
    } else {
      for (const key of [...this.rateLimitAlerts]) {
        if (key.startsWith('reached:')) release(key);
      }
    }

    const spend = snapshot.individualLimit;
    if (snapshot.spendControlReached === true && spend) {
      if (claim('spend')) {
        this.emit({
          type: 'event',
          name: 'rate_limit',
          payload: {
            kind: 'spend',
            limit: spend.limit,
            remainingPercent: spend.remainingPercent,
            resetsAt: spend.resetsAt,
          },
        });
      }
    } else {
      release('spend');
    }

    // A reached type already names the depletion; reporting credits too would repeat it.
    const credits = snapshot.credits;
    if (!reached && credits && credits.unlimited === false && credits.hasCredits === false) {
      if (claim('credits')) {
        this.emit({ type: 'event', name: 'rate_limit', payload: { kind: 'credits', balance: credits.balance ?? null } });
      }
    } else {
      release('credits');
    }
  }

  private handleSessionConfigured(params: {
    sessionId: string;
    model?: string | null;
    reasoningEffort?: string | null;
  }): void {
    this.sessionId = params.sessionId;
    logger.debug(`[CodexBackend] Session configured: model=${params.model}, sessionId=${params.sessionId}`);
    this.emit({
      type: 'event',
      name: 'session_configured',
      payload: {
        sessionId: params.sessionId,
        model: params.model ?? undefined,
        ...(params.reasoningEffort ? { reasoningEffort: params.reasoningEffort } : {}),
      },
    });
  }

  // ─── Item Event Mapping ──────────────────────────────────────

  private handleItemStarted(item: Record<string, any> | undefined): void {
    if (!item) return;

    switch (item.type) {
      case 'commandExecution':
        this.emit({
          type: 'tool-call',
          toolName: 'CodexBash',
          callId: item.id,
          args: {
            command: item.command,
            cwd: item.cwd,
            // Forward commandActions as parsed_cmd for app display (read file detection)
            ...(Array.isArray(item.commandActions) && item.commandActions.length > 0
              ? { parsed_cmd: item.commandActions }
              : {}),
          },
        });
        break;

      case 'fileChange':
        this.emit({
          type: 'patch-apply-begin',
          call_id: item.id,
          auto_approved: item.status !== 'declined',
          changes: this.normalizeFileChanges(item.changes),
        });
        break;

      case 'mcpToolCall':
        this.emit({
          type: 'tool-call',
          toolName: buildMcpToolName(item.server, item.tool),
          callId: item.id,
          args: (item.arguments ?? {}) as Record<string, unknown>,
        });
        break;

      case 'webSearch':
        this.emit({
          type: 'tool-call',
          toolName: 'web_search',
          callId: item.id,
          args: item.query ? { query: item.query } : {},
        });
        break;

      case 'imageView':
        this.emit({
          type: 'tool-call',
          toolName: 'view_image',
          callId: item.id,
          args: { path: item.path },
        });
        break;

      case 'sleep': {
        const sleep = item as SleepThreadItem;
        this.openedSleeps.add(sleep.id);
        this.emit({
          type: 'tool-call',
          toolName: 'Sleep',
          callId: sleep.id,
          args: { duration_ms: sleep.durationMs },
        });
        break;
      }

      case 'userMessage':
        // A steered message the agent has taken in now
        if (item.clientId && this.unreadSteers.delete(item.clientId)) {
          this.emit({ type: 'steer', pendingId: item.clientId, outcome: 'read' });
        }
        break;

      case 'contextCompaction':
        this.compactionCompletedInTurn = false;
        this.lastCompactedTurnId = null;
        this.emit({ type: 'event', name: 'context_compaction_started', payload: item });
        break;

      case 'agentMessage':
      case 'reasoning':
      case 'plan':
      case 'imageGeneration':
      case 'enteredReviewMode':
      case 'exitedReviewMode':
        // These items are handled via delta notifications or turn/completed. The review markers
        // are reported once, on completion, so they cannot show up twice.
        break;

      default:
        logger.debug(`[CodexBackend] Unhandled item/started type: ${item.type}`);
        break;
    }
  }

  private handleItemCompleted(item: Record<string, any> | undefined, turnId: string | null = null): void {
    if (!item) return;

    switch (item.type) {
      case 'commandExecution':
        this.emit({
          type: 'tool-result',
          toolName: 'CodexBash',
          callId: item.id,
          result: {
            stdout: item.aggregatedOutput ?? '',
            stderr: '',
            exit_code: item.exitCode ?? 0,
            formatted_output: item.aggregatedOutput,
          },
        });
        break;

      case 'fileChange':
        this.emit({
          type: 'patch-apply-end',
          call_id: item.id,
          stdout: '',
          stderr: '',
          success: item.status === 'completed',
        });
        break;

      case 'mcpToolCall':
        this.emit({
          type: 'tool-result',
          toolName: buildMcpToolName(item.server, item.tool),
          callId: item.id,
          result: item.status === 'failed'
            ? { error: item.error?.message ?? 'MCP tool call failed' }
            : item.result,
        });
        break;

      case 'webSearch':
        this.emit({
          type: 'tool-result',
          toolName: 'web_search',
          callId: item.id,
          result: { query: item.query, action: item.action },
        });
        break;

      case 'sleep': {
        const sleep = item as SleepThreadItem;
        // A completed-only item still gets a call to pair with, so the step renders.
        if (!this.openedSleeps.delete(sleep.id)) {
          this.emit({
            type: 'tool-call',
            toolName: 'Sleep',
            callId: sleep.id,
            args: { duration_ms: sleep.durationMs },
          });
        }
        this.emit({
          type: 'tool-result',
          toolName: 'Sleep',
          callId: sleep.id,
          result: { duration_ms: sleep.durationMs },
        });
        break;
      }

      case 'enteredReviewMode':
      case 'exitedReviewMode': {
        const review = item as ReviewModeThreadItem;
        this.emit({
          type: 'event',
          name: 'review_mode',
          payload: {
            entered: review.type === 'enteredReviewMode',
            review: review.review,
          },
        });
        break;
      }

      case 'agentMessage':
        // Full message text available in item.text
        this.emit({ type: 'model-output', fullText: item.text });
        break;

      case 'reasoning':
        // Full reasoning available in item.content
        if (Array.isArray(item.content) && item.content.length > 0) {
          this.emit({ type: 'event', name: 'reasoning', payload: { text: item.content.join('') } });
        }
        break;

      case 'contextCompaction':
        if (!this.compactionCompletedInTurn) {
          this.compactionCompletedInTurn = true;
          this.lastCompactedTurnId = turnId ?? this.runningTurnId;
          this.emit({ type: 'event', name: 'context_compacted', payload: item });
        }
        break;

      case 'imageGeneration': {
        const generation = item as ImageGenerationThreadItem;
        const savedPath = typeof generation.savedPath === 'string' && generation.savedPath ? generation.savedPath : null;
        const prompt = typeof generation.revisedPrompt === 'string' && generation.revisedPrompt ? generation.revisedPrompt : null;
        // Emitted as one completed step: the generated file only exists now, and registering the
        // call's `path` is what lets the app preview it.
        this.emit({
          type: 'tool-call',
          toolName: 'image_generation',
          callId: generation.id,
          args: {
            ...(savedPath ? { path: savedPath } : {}),
            ...(prompt ? { prompt } : {}),
          },
        });
        this.emit({
          type: 'tool-result',
          toolName: 'image_generation',
          callId: generation.id,
          result: {
            status: generation.status,
            ...(savedPath ? { path: savedPath } : {}),
            ...(prompt ? { prompt } : {}),
            ...(generation.failure ? { failure: generation.failure } : {}),
          },
        });
        break;
      }

      case 'plan': {
        const plan = item as PlanThreadItem;
        // The completed item is the authoritative text; its deltas are partial.
        if (typeof plan.text === 'string' && plan.text.trim()) {
          this.emit({ type: 'event', name: 'plan_item', payload: { id: plan.id, text: plan.text } });
        }
        break;
      }

      case 'userMessage':
      case 'imageView':
        // Informational
        break;

      default:
        logger.debug(`[CodexBackend] Unhandled item/completed type: ${item.type}`);
        break;
    }
  }

  /** No turn runs now: the messages steered into it that the agent never took in are dropped. */
  private endRunningTurn(): void {
    this.runningTurnId = null;
    this.openedSleeps.clear();
    for (const clientId of this.unreadSteers) {
      this.emit({ type: 'steer', pendingId: clientId, outcome: 'dropped' });
    }
    this.unreadSteers.clear();
  }

  private handleTurnCompleted(turn: Record<string, any> | undefined): void {
    // Reported before the turn's end
    this.awaitingCompactCompletion = false;
    this.compactTurnStarted = false;
    this.compactionCompletedInTurn = false;
    this.endRunningTurn();

    if (!turn) {
      this.emit({ type: 'status', status: 'idle' });
      this.resolveTurnComplete();
      return;
    }

    const status = turn.status as string;

    if (status === 'failed' && turn.error) {
      const errorMsg = turn.error.message ?? 'Turn failed';
      this.emit({ type: 'status', status: 'error', detail: errorMsg });
      this.resolveTurnComplete(new Error(errorMsg));
      return;
    }

    if (status === 'interrupted') {
      this.emit({ type: 'status', status: 'idle', detail: 'aborted' });
    } else {
      this.emit({ type: 'status', status: 'idle' });
    }

    this.resolveTurnComplete();
  }

  private handleTokenUsage(tokenUsage: ThreadTokenUsage | undefined): void {
    if (!tokenUsage) return;

    this.emit({
      type: 'token-count',
      total_token_usage: {
        input_tokens: tokenUsage.total.inputTokens,
        cached_input_tokens: tokenUsage.total.cachedInputTokens,
        output_tokens: tokenUsage.total.outputTokens,
        reasoning_output_tokens: tokenUsage.total.reasoningOutputTokens,
        total_tokens: tokenUsage.total.totalTokens,
      },
      last_token_usage: {
        input_tokens: tokenUsage.last.inputTokens,
        cached_input_tokens: tokenUsage.last.cachedInputTokens,
        output_tokens: tokenUsage.last.outputTokens,
        reasoning_output_tokens: tokenUsage.last.reasoningOutputTokens,
        total_tokens: tokenUsage.last.totalTokens,
      },
      model_context_window: tokenUsage.modelContextWindow,
    });
  }

  private handleErrorNotification(params: Record<string, any>): void {
    const error = params.error;
    const errorDetail = typeof error?.message === 'string' ? error.message : JSON.stringify(error);
    const message = errorDetail && errorDetail !== 'undefined' ? errorDetail : 'Codex error';
    // Surface error to UI; don't resolve normal turns — let turn/completed handle lifecycle.
    // For standalone compaction that fails before any turn/started arrives and will not retry,
    // unblock waitForResponseComplete() with the error.
    this.emit({ type: 'status', status: 'error', detail: message });
    if (this.awaitingCompactCompletion && !this.compactTurnStarted && params.willRetry !== true) {
      this.awaitingCompactCompletion = false;
      this.resolveTurnComplete(new Error(message));
    }
  }

  // ─── Server Request Handler (Approvals) ─────────────────────

  private handleServerRequest(method: string, params: unknown, id: number | string): void {
    const p = (params ?? {}) as Record<string, any>;
    const requestThreadId = typeof p.threadId === 'string'
      ? p.threadId
      : (typeof p.conversationId === 'string'
        ? p.conversationId
        : (typeof p.thread?.id === 'string' ? p.thread.id : null));
    if (this.sideThreadId && requestThreadId === this.sideThreadId) {
      this.handleSideThreadServerRequest(method, id);
      return;
    }
    if (
      requestThreadId !== null
      && (
        this.closedSideThreadIds.has(requestThreadId)
        || (this.threadId !== null && requestThreadId !== this.threadId)
      )
    ) {
      logger.debug(`[CodexBackend] Auto-declining server request for non-main thread ${requestThreadId}: ${method}`);
      this.handleSideThreadServerRequest(method, id);
      return;
    }

    switch (method) {
      // Legacy approval requests (deprecated but may still be sent)
      case Methods.APPLY_PATCH_APPROVAL:
        this.handlePatchApproval(params as ApplyPatchApprovalParams, id);
        break;

      case Methods.EXEC_COMMAND_APPROVAL:
        this.handleExecApproval(params as ExecCommandApprovalParams, id);
        break;

      // New v2 approval requests
      case Methods.COMMAND_EXECUTION_APPROVAL:
        this.handleCommandExecutionApproval(params as CommandExecutionApprovalParams, id);
        break;

      case Methods.FILE_CHANGE_APPROVAL:
        this.handleFileChangeApproval(params as FileChangeApprovalParams, id);
        break;

      case Methods.TOOL_REQUEST_USER_INPUT:
        this.handleToolRequestUserInput(params as ToolRequestUserInputParams, id);
        break;

      case Methods.PERMISSIONS_APPROVAL:
        this.handlePermissionsApproval(params as PermissionsRequestApprovalParams, id);
        break;

      case Methods.MCP_ELICITATION:
        this.handleMcpElicitation(params, id);
        break;

      // Dynamic tool calls — not supported, respond with error
      case Methods.TOOL_CALL:
        this.peer.respond(id, { success: false, contentItems: [] });
        break;

      default:
        // Respond with null to unblock unknown server requests
        logger.debug(`[CodexBackend] Unhandled server request: ${method}`);
        this.peer.respond(id, null);
        break;
    }
  }

  // ─── Legacy Approval Handlers ─────────────────────────────────

  private handlePatchApproval(params: ApplyPatchApprovalParams, jsonRpcId: number | string): void {
    const rawParams = params as unknown as ApprovalParams;
    const callId = this.getApprovalCallId(rawParams);
    if (!callId) {
      logger.warn('[CodexBackend] applyPatchApproval missing callId/call_id; denying request');
      this.peer.respond(jsonRpcId, {
        decision: this.formatLegacyDecision('denied', 'Approval request did not include a call ID.'),
      });
      return;
    }

    const reason = this.getApprovalReason(rawParams);
    const changes = this.getPatchChanges(rawParams);

    if (this.options.permissionHandler) {
      // Store pending approval for respondToPermission()
      this.pendingApprovals.set(callId, { jsonRpcId, callId, protocol: 'legacy' });

      // Delegate to permission handler
      this.options.permissionHandler
        .handleToolCall(callId, 'CodexPatch', {
          changes,
          reason,
        })
        .then((result) => {
          // If still pending (not already responded via respondToPermission)
          if (this.pendingApprovals.has(callId)) {
            this.pendingApprovals.delete(callId);
            const decision = this.mapLegacyDecision(result.decision);
            this.peer.respond(jsonRpcId, {
              decision: this.formatLegacyDecision(decision, result.reason ?? reason),
            });

            // Queue feedback for denied/abort with reason
            if ((decision === 'denied' || decision === 'abort') && reason) {
              this.feedbackQueue.push(reason);
            }
          }
        })
        .catch(() => {
          // Permission handler error/cancel - deny
          if (this.pendingApprovals.has(callId)) {
            this.pendingApprovals.delete(callId);
            this.peer.respond(jsonRpcId, {
              decision: this.formatLegacyDecision('denied', 'Permission handler rejected the request.'),
            });
          }
        });
    } else {
      // No handler - auto-approve
      this.peer.respond(jsonRpcId, { decision: 'approved' as ReviewDecision });
    }
  }

  private handleExecApproval(params: ExecCommandApprovalParams, jsonRpcId: number | string): void {
    const rawParams = params as unknown as ApprovalParams;
    const callId = this.getApprovalCallId(rawParams);
    if (!callId) {
      logger.warn('[CodexBackend] execCommandApproval missing callId/call_id; denying request');
      this.peer.respond(jsonRpcId, {
        decision: this.formatLegacyDecision('denied', 'Approval request did not include a call ID.'),
      });
      return;
    }

    const reason = this.getApprovalReason(rawParams);
    const command = this.getExecCommand(rawParams);
    const cwd = this.getExecCwd(rawParams);

    if (this.options.permissionHandler) {
      this.pendingApprovals.set(callId, { jsonRpcId, callId, protocol: 'legacy' });

      this.options.permissionHandler
        .handleToolCall(callId, 'CodexBash', {
          command,
          cwd,
          reason,
        })
        .then((result) => {
          if (this.pendingApprovals.has(callId)) {
            this.pendingApprovals.delete(callId);
            const decision = this.mapLegacyDecision(result.decision);
            this.peer.respond(jsonRpcId, {
              decision: this.formatLegacyDecision(decision, result.reason ?? reason),
            });

            // Queue feedback for denied/abort with reason
            if ((decision === 'denied' || decision === 'abort') && reason) {
              this.feedbackQueue.push(reason);
            }
          }
        })
        .catch(() => {
          if (this.pendingApprovals.has(callId)) {
            this.pendingApprovals.delete(callId);
            this.peer.respond(jsonRpcId, {
              decision: this.formatLegacyDecision('denied', 'Permission handler rejected the request.'),
            });
          }
        });
    } else {
      this.peer.respond(jsonRpcId, { decision: 'approved' as ReviewDecision });
    }
  }

  // ─── V2 Approval Handlers ──────────────────────────────────────

  private handleCommandExecutionApproval(params: CommandExecutionApprovalParams, jsonRpcId: number | string): void {
    const callId = params.approvalId ?? params.itemId;
    this.dispatchV2Approval(callId, jsonRpcId, 'CodexBash', {
      command: params.command ? [params.command] : [],
      cwd: params.cwd ?? '',
      reason: params.reason,
      kind: params.kind ?? 'command',
      approvalId: params.approvalId,
      parsed_cmd: params.commandActions ?? undefined,
      proposedExecpolicyAmendment: params.proposedExecpolicyAmendment ?? undefined,
    }, params.reason);
  }

  private handleFileChangeApproval(params: FileChangeApprovalParams, jsonRpcId: number | string): void {
    this.dispatchV2Approval(params.itemId, jsonRpcId, 'CodexPatch', {
      reason: params.reason,
      grantRoot: params.grantRoot,
    }, params.reason);
  }

  private dispatchV2Approval(
    callId: string,
    jsonRpcId: number | string,
    toolName: string,
    args: Record<string, unknown>,
    feedbackReason?: string | null,
  ): void {
    if (this.options.permissionHandler) {
      this.pendingApprovals.set(callId, { jsonRpcId, callId, protocol: 'v2' });

      this.options.permissionHandler
        .handleToolCall(callId, toolName, args)
        .then((result) => {
          if (this.pendingApprovals.has(callId)) {
            this.pendingApprovals.delete(callId);
            const decision: V2ApprovalDecision = result.execpolicyAmendment
              ? { acceptWithExecpolicyAmendment: { execpolicy_amendment: result.execpolicyAmendment } }
              : this.mapV2Decision(result.decision);
            this.peer.respond(jsonRpcId, { decision });

            if ((decision === 'decline' || decision === 'cancel') && feedbackReason) {
              this.feedbackQueue.push(feedbackReason);
            }
          }
        })
        .catch(() => {
          if (this.pendingApprovals.has(callId)) {
            this.pendingApprovals.delete(callId);
            this.peer.respond(jsonRpcId, { decision: 'decline' as V2ApprovalDecision });
          }
        });
    } else {
      this.peer.respond(jsonRpcId, { decision: 'accept' as V2ApprovalDecision });
    }
  }

  private handleToolRequestUserInput(params: ToolRequestUserInputParams, jsonRpcId: number | string): void {
    const questions = params.questions.map((question) => ({
      id: question.id,
      header: question.header,
      question: question.question,
      options: question.options ?? [],
      multiSelect: false,
      isOther: question.isOther ?? false,
      isSecret: question.isSecret ?? false,
    }));
    const input = {
      questions,
      isBlocking: params.isBlocking,
    };

    this.emit({
      type: 'tool-call',
      toolName: 'AskUserQuestion',
      callId: params.itemId,
      args: input,
    });

    if (!this.options.permissionHandler) {
      this.peer.respond(jsonRpcId, { answers: {} });
      this.emit({
        type: 'tool-result',
        toolName: 'AskUserQuestion',
        callId: params.itemId,
        result: { answers: {} },
      });
      return;
    }

    this.options.permissionHandler
      .handleToolCall(params.itemId, 'AskUserQuestion', input)
      .then((result) => {
        const answers = result.decision === 'approved' || result.decision === 'approved_for_session'
          ? result.answers ?? {}
          : {};
        const protocolAnswers = Object.fromEntries(params.questions.map((question) => [
          question.id,
          { answers: answers[question.id] ? [answers[question.id]] : [] },
        ]));
        const displayAnswers = Object.fromEntries(params.questions.map((question) => [
          question.id,
          question.isSecret && answers[question.id] ? '********' : answers[question.id] ?? '',
        ]));

        this.peer.respond(jsonRpcId, { answers: protocolAnswers });
        this.emit({
          type: 'tool-result',
          toolName: 'AskUserQuestion',
          callId: params.itemId,
          result: { answers: displayAnswers },
        });
      })
      .catch((err) => {
        logger.warn('[CodexBackend] User input permission handler rejected', err);
        this.peer.respond(jsonRpcId, { answers: {} });
        this.emit({
          type: 'tool-result',
          toolName: 'AskUserQuestion',
          callId: params.itemId,
          result: { answers: {} },
        });
      });
  }

  private handlePermissionsApproval(params: PermissionsRequestApprovalParams, jsonRpcId: number | string): void {
    const callId = `codex-permissions-${String(jsonRpcId)}`;
    const input = {
      cwd: params.cwd,
      reason: params.reason,
      permissions: params.permissions,
    };

    this.emit({ type: 'tool-call', toolName: 'CodexPermissions', callId, args: input });

    if (!this.options.permissionHandler) {
      this.peer.respond(jsonRpcId, { permissions: params.permissions, scope: 'turn' });
      this.emit({ type: 'tool-result', toolName: 'CodexPermissions', callId, result: { approved: true } });
      return;
    }

    this.options.permissionHandler
      .handleToolCall(callId, 'CodexPermissions', input)
      .then((result) => {
        const approved = result.decision === 'approved' || result.decision === 'approved_for_session';
        this.peer.respond(jsonRpcId, {
          permissions: approved ? params.permissions : {},
          scope: result.decision === 'approved_for_session' ? 'session' : 'turn',
        });
        this.emit({
          type: 'tool-result',
          toolName: 'CodexPermissions',
          callId,
          result: { approved },
        });
      })
      .catch((err) => {
        logger.warn('[CodexBackend] Permissions approval handler rejected', err);
        this.peer.respond(jsonRpcId, { permissions: {}, scope: 'turn' });
        this.emit({ type: 'tool-result', toolName: 'CodexPermissions', callId, result: { approved: false } });
      });
  }

  // ─── MCP Elicitation / Tool Approval ───────────────────────────

  /**
   * Codex reuses `mcpServer/elicitation/request` for both structured user input
   * and MCP tool-call approvals (kind = `mcp_tool_call`). We decline other
   * elicitations and delegate tool calls to the permission handler, which
   * approves Happy's never-ask tools itself and surfaces the rest in the app UI.
   */
  private handleMcpElicitation(params: unknown, jsonRpcId: number | string): void {
    const parsed = parseElicitationMeta(params);

    if (parsed.approvalKind !== 'mcp_tool_call') {
      this.peer.respond(jsonRpcId, { action: 'decline' });
      return;
    }

    if (!this.options.permissionHandler) {
      this.peer.respond(jsonRpcId, { action: 'decline' });
      return;
    }

    const fullToolName = parsed.serverName && parsed.toolName
      ? buildMcpToolName(parsed.serverName, parsed.toolName)
      : (parsed.toolName || parsed.serverName || 'mcp_tool_call');
    const callId = `mcp-elicit-${String(jsonRpcId)}`;

    this.options.permissionHandler
      .handleToolCall(callId, fullToolName, parsed.toolParams)
      .then((result) => {
        logger.debug('[CodexBackend] MCP elicitation decision', { callId, decision: result.decision });
        if (result.decision !== 'approved' && result.decision !== 'approved_for_session') {
          this.peer.respond(jsonRpcId, { action: 'decline' });
          return;
        }
        const response = result.decision === 'approved_for_session'
          ? { action: 'accept', meta: { persist: 'session' as const } }
          : { action: 'accept' };
        this.peer.respond(jsonRpcId, response);
      })
      .catch((err) => {
        logger.warn('[CodexBackend] MCP elicitation permission handler rejected', err);
        this.peer.respond(jsonRpcId, { action: 'decline' });
      });
  }

  // ─── Decision Mapping ──────────────────────────────────────────

  private mapLegacyDecision(decision: string): ReviewDecision {
    switch (decision) {
      case 'approved': return 'approved';
      case 'approved_for_session': return 'approved_for_session';
      case 'abort': return 'abort';
      case 'denied':
      default:
        return 'denied';
    }
  }

  private formatLegacyDecision(
    decision: ReviewDecision,
    rejection?: string | null,
  ): LegacyApprovalResponseDecision {
    if (decision !== 'denied' || !this.structuredLegacyDenials) {
      return decision;
    }

    return {
      denied: {
        rejection: rejection?.trim() || 'User denied the request.',
      },
    };
  }

  private mapV2Decision(decision: string): V2ApprovalDecision {
    switch (decision) {
      case 'approved':
      case 'accept': return 'accept';
      case 'approved_for_session':
      case 'acceptForSession': return 'acceptForSession';
      case 'abort':
      case 'cancel': return 'cancel';
      case 'denied':
      case 'decline':
      default:
        return 'decline';
    }
  }

  // ─── Approval Param Helpers (for legacy handlers) ──────────────

  private getApprovalCallId(params: ApprovalParams): string | null {
    if (typeof params.callId === 'string' && params.callId.length > 0) {
      return params.callId;
    }
    if (typeof params.call_id === 'string' && params.call_id.length > 0) {
      return params.call_id;
    }
    return null;
  }

  private getApprovalReason(params: ApprovalParams): string | undefined {
    if (typeof params.reason === 'string' && params.reason.length > 0) {
      return params.reason;
    }
    return undefined;
  }

  private getPatchChanges(params: ApprovalParams): Record<string, unknown> {
    const fileChanges = params.fileChanges;
    if (fileChanges && typeof fileChanges === 'object') {
      return fileChanges as Record<string, unknown>;
    }
    const snakeFileChanges = params.file_changes;
    if (snakeFileChanges && typeof snakeFileChanges === 'object') {
      return snakeFileChanges as Record<string, unknown>;
    }
    return {};
  }

  private getExecCommand(params: ApprovalParams): string[] {
    const command = params.command;
    if (Array.isArray(command)) {
      return command.filter((part): part is string => typeof part === 'string');
    }
    const parsedCmd = params.parsedCmd;
    if (Array.isArray(parsedCmd)) {
      return parsedCmd.map(String);
    }
    const snakeParsedCmd = params.parsed_cmd;
    if (Array.isArray(snakeParsedCmd)) {
      return snakeParsedCmd.map(String);
    }
    return [];
  }

  private getExecCwd(params: ApprovalParams): string {
    if (typeof params.cwd === 'string') {
      return params.cwd;
    }
    return '';
  }

  // ─── Data Normalization ─────────────────────────────────────

  /**
   * Normalize v2 FileUpdateChange[] to v1 map format { [filePath]: { add?, modify?, delete? } }.
   *
   * v2 protocol: changes is an array of { path, kind: { type: "add"|"update"|"delete" }, diff }
   * v1/app format: changes is { [filePath]: { add?: obj, modify?: obj, delete?: obj } }
   */
  private normalizeFileChanges(changes: unknown): Record<string, Record<string, unknown>> {
    if (!changes || !Array.isArray(changes)) {
      return (changes ?? {}) as Record<string, Record<string, unknown>>;
    }

    const result: Record<string, Record<string, unknown>> = {};
    for (const entry of changes) {
      const c = entry as Record<string, any>;
      const filePath = typeof c.path === 'string' ? c.path : `unknown_${Object.keys(result).length}`;
      const kindType = typeof c.kind?.type === 'string' ? c.kind.type : 'update';

      const ops: Record<string, unknown> = {};
      if (kindType === 'add') ops.add = true;
      else if (kindType === 'delete') ops.delete = true;
      else ops.modify = true;
      result[filePath] = ops;
    }
    return result;
  }

  // ─── Public Accessors ───────────────────────────────────────

  /** Get the current thread ID (backward-compat: aliased as conversationId) */
  getConversationId(): string | null {
    return this.threadId;
  }

  /** Get the Codex session ID (may differ from threadId after session_configured) */
  getSessionId(): string | null {
    return this.sessionId;
  }

  /** Check if the backend is alive */
  get isAlive(): boolean {
    return !this.disposed && this.peer.isAlive;
  }

  /** Get the process PID */
  get pid(): number | undefined {
    return this.peer.pid;
  }
}
