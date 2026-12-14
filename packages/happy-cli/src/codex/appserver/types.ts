/**
 * Codex App-Server JSON-RPC Protocol Types (V2 — thread/turn model)
 *
 * Type definitions for the Codex CLI app-server mode (≥ v0.112.0), which uses
 * a JSON-RPC protocol over stdin/stdout with a thread/turn lifecycle.
 *
 * References:
 * - docs/codex-app-server-0.167.1/ (generated JSON schemas, local-only; regenerate via
 *   `npx -y @openai/codex@<ver> app-server generate-json-schema [--experimental] --out <dir>`)
 * - protocolVocabulary.ts / protocolCoverage.ts — the 0.167.1 item and notification vocabulary,
 *   with every name classified as handled, ignored, or pending
 */

// ─── Wire Format ───────────────────────────────────────────────

export type RequestId = string | number;

/** Client-to-server or server-to-client request */
export interface JsonRpcRequest {
  id: RequestId;
  method: string;
  params?: unknown;
}

/** Notification (no id, no response expected) */
export interface JsonRpcNotification {
  method: string;
  params?: unknown;
}

/** Server response (has id + result) */
export interface JsonRpcResponse {
  id: RequestId;
  result: unknown;
}

/** Server error response (has id + error) */
export interface JsonRpcErrorResponse {
  id: RequestId;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
}

/** Union of all possible wire messages */
export type JsonRpcMessage =
  | JsonRpcRequest
  | JsonRpcNotification
  | JsonRpcResponse
  | JsonRpcErrorResponse;

// ─── Initialize ────────────────────────────────────────────────

export interface InitializeParams {
  clientInfo: {
    name: string;
    title?: string | null;
    version: string;
  };
  capabilities?: unknown | null;
}

export interface InitializeResponse {
  userAgent: string;
}

// ─── Thread Management ─────────────────────────────────────────

export interface ThreadStartParams {
  cwd?: string | null;
  model?: string | null;
  modelProvider?: string | null;
  baseInstructions?: string | null;
  developerInstructions?: string | null;
  config?: Record<string, unknown> | null;
  approvalPolicy?: ApprovalPolicy | null;
  approvalsReviewer?: ApprovalsReviewer | null;
  sandbox?: SandboxMode | null;
  serviceTier?: ServiceTier | null;
  ephemeral?: boolean | null;
}

export type ApprovalPolicy = 'untrusted' | 'on-request' | 'never';
/** Who approval requests go to: the user, or Codex's reviewer subagent ("Approve for me"). */
export type ApprovalsReviewer = 'user' | 'auto_review';
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';
export type ServiceTier = 'fast' | 'flex';

export interface Thread {
  id: string;
  name?: string | null;
  cwd: string;
  status: unknown;
  source: unknown;
  preview: string;
  turns: Turn[];
  createdAt: number;
  updatedAt: number;
  cliVersion: string;
  modelProvider: string;
  ephemeral: boolean;
  path?: string | null;
  gitInfo?: unknown;
  agentNickname?: string | null;
  agentRole?: string | null;
}

export interface ThreadStartResponse {
  thread: Thread;
  model: string;
  modelProvider: string;
  cwd: string;
  approvalPolicy: ApprovalPolicy;
  sandbox: unknown;
  reasoningEffort?: string | null;
  serviceTier?: ServiceTier | null;
}

export interface ThreadResumeParams {
  threadId: string;
  path?: string | null;
  cwd?: string | null;
  model?: string | null;
  modelProvider?: string | null;
  baseInstructions?: string | null;
  developerInstructions?: string | null;
  config?: Record<string, unknown> | null;
  approvalPolicy?: ApprovalPolicy | null;
  approvalsReviewer?: ApprovalsReviewer | null;
  sandbox?: SandboxMode | null;
  serviceTier?: ServiceTier | null;
}

export interface ThreadResumeResponse {
  thread: Thread;
  model: string;
  modelProvider: string;
  cwd: string;
  approvalPolicy: ApprovalPolicy;
  sandbox: unknown;
  reasoningEffort?: string | null;
  serviceTier?: ServiceTier | null;
}

export interface ThreadForkParams {
  threadId: string;
  excludeTurns: boolean;
  ephemeral?: boolean;
  lastTurnId?: string;
  sandbox?: SandboxMode | null;
  approvalPolicy?: ApprovalPolicy | null;
}

export interface ThreadInjectItemsParams {
  threadId: string;
  items: Array<Record<string, unknown>>;
}

export interface ThreadUnsubscribeParams {
  threadId: string;
}

export interface ThreadUnsubscribeResponse {
  status: 'notLoaded' | 'notSubscribed' | 'unsubscribed';
}

export type ThreadForkResponse = ThreadStartResponse;

export interface ThreadNameUpdatedParams {
  threadId: string;
  threadName?: string | null;
}

/** The settings Codex reports when the model, effort, or sandbox changes inside the thread. */
export interface ThreadSettings {
  model: string;
  modelProvider: string;
  effort?: string | null;
  cwd?: string;
  [key: string]: unknown;
}

export interface ThreadSettingsUpdatedParams {
  threadId: string;
  threadSettings: ThreadSettings;
}

export interface WarningParams {
  message: string;
  threadId?: string | null;
}

export interface GuardianWarningParams {
  message: string;
  threadId: string;
}

export interface ThreadTurnsListResponse {
  data: Turn[];
  nextCursor: string | null;
}

// ─── Turn Management ───────────────────────────────────────────

export interface TurnStartParams {
  threadId: string;
  input: UserInput[];
  cwd?: string | null;
  model?: string | null;
  approvalPolicy?: ApprovalPolicy | null;
  effort?: string | null;
  serviceTier?: ServiceTier | null;
}

export type UserInput =
  | { type: 'text'; text: string }
  | { type: 'image'; url: string }
  | { type: 'localImage'; path: string };

export interface TurnStartResponse {
  turn: Turn;
}

export interface Turn {
  id: string;
  status: TurnStatus;
  items: ThreadItem[];
  error?: TurnError | null;
}

export type TurnStatus = 'completed' | 'interrupted' | 'failed' | 'inProgress';

export interface TurnError {
  message: string;
  codexErrorInfo?: unknown;
  additionalDetails?: string | null;
}

/** Input for the running turn, without interrupting it; fails when `expectedTurnId` is not the running one */
export interface TurnSteerParams {
  threadId: string;
  expectedTurnId: string;
  input: UserInput[];
  /** Comes back as the `clientId` of the turn's `userMessage` item once the agent takes the input in */
  clientUserMessageId?: string | null;
}

export interface TurnInterruptParams {
  threadId: string;
  turnId: string;
}

export interface TurnInterruptResponse {}

// ─── ThreadItem ────────────────────────────────────────────────

/** Discriminated union of thread item types */
export type ThreadItem = { id: string; type: string; [key: string]: unknown };

/** Display item emitted by the interruptible `clock.sleep` tool. */
export interface SleepThreadItem {
  id: string;
  type: 'sleep';
  durationMs: number;
}

/** A `/review` run's start or end. */
export interface ReviewModeThreadItem {
  id: string;
  type: 'enteredReviewMode' | 'exitedReviewMode';
  review: string;
}

/** Codex's proposed plan; the completed item is the authoritative text. */
export interface PlanThreadItem {
  id: string;
  type: 'plan';
  text: string;
}

/** A generated image that Codex saved to disk. */
export interface ImageGenerationThreadItem {
  id: string;
  type: 'imageGeneration';
  status: string;
  savedPath?: string | null;
  revisedPrompt?: string | null;
  failure?: unknown;
}

export type HookEventName =
  | 'preToolUse'
  | 'postToolUse'
  | 'preModelRequest'
  | 'postModelRequest'
  | 'sessionStart'
  | 'sessionEnd'
  | 'userPromptSubmit'
  | 'subagentStart'
  | 'subagentStop'
  | 'stop'
  | 'interrupt'
  | 'preCompact'
  | 'postCompact'
  | 'permissionRequest';

export type HookRunStatus = 'running' | 'completed' | 'failed' | 'blocked' | 'stopped';

export interface HookRunSummary {
  id: string;
  eventName: HookEventName;
  status: HookRunStatus;
  handlerType?: string;
  executionMode?: string;
  durationMs?: number | null;
  statusMessage?: string | null;
  entries?: Array<{ kind: string; text: string }>;
}

export interface HookNotificationParams {
  threadId: string;
  turnId?: string | null;
  run: HookRunSummary;
}

export type GuardianRiskLevel = 'low' | 'medium' | 'high' | 'critical';
export type GuardianApprovalReviewStatus = 'inProgress' | 'approved' | 'denied' | 'timedOut' | 'aborted';

export interface GuardianApprovalReview {
  status: GuardianApprovalReviewStatus;
  rationale?: string | null;
  riskLevel?: GuardianRiskLevel | null;
}

/** The action an auto-review looked at; only `type` is relied on, the rest is per-action detail. */
export type GuardianApprovalReviewAction = Record<string, unknown> & { type?: string };

export interface AutoApprovalReviewStartedParams {
  threadId: string;
  turnId: string;
  reviewId: string;
  startedAtMs: number;
  action: GuardianApprovalReviewAction;
  review: GuardianApprovalReview;
  targetItemId?: string | null;
}

export interface AutoApprovalReviewCompletedParams extends AutoApprovalReviewStartedParams {
  completedAtMs: number;
  decisionSource: string;
}

export interface StrictReviewRequiredParams {
  threadId: string;
  turnId: string;
  startedAtMs: number;
}

export interface RateLimitWindow {
  usedPercent: number;
  windowDurationMins?: number | null;
  /** Unix seconds, or milliseconds from a newer server. */
  resetsAt?: number | null;
}

export interface CreditsSnapshot {
  hasCredits: boolean;
  unlimited: boolean;
  balance?: string | null;
}

export interface SpendControlLimitSnapshot {
  unit?: string | null;
  limit: string;
  remainingPercent: number;
  resetsAt: number;
  used: string;
}

/** Account-wide quota; updates are sparse, so a missing window keeps the last known one. */
export interface RateLimitSnapshot {
  limitId?: string | null;
  limitName?: string | null;
  normalModelSlug?: string | null;
  planType?: string | null;
  primary?: RateLimitWindow | null;
  secondary?: RateLimitWindow | null;
  credits?: CreditsSnapshot | null;
  individualLimit?: SpendControlLimitSnapshot | null;
  rateLimitReachedType?: string | null;
  spendControlReached?: boolean | null;
}

export interface RateLimitResetCredit {
  id: string;
  resetType: string;
  status: string;
  grantedAt: number;
  expiresAt?: number | null;
  title?: string | null;
  description?: string | null;
}

export interface RateLimitResetCreditsSummary {
  availableCount: number;
  credits?: RateLimitResetCredit[] | null;
}

export interface GetAccountRateLimitsParams {
  threadId?: string | null;
  supportsLunaReserve?: boolean;
  excludeResetCreditDetails?: boolean;
}

export interface GetAccountRateLimitsResponse {
  ordinaryUsageAllowed?: boolean | null;
  rateLimits: RateLimitSnapshot;
  rateLimitsByLimitId?: Record<string, RateLimitSnapshot | undefined> | null;
  rateLimitResetCredits?: RateLimitResetCreditsSummary | null;
  accountId?: string | null;
  rateLimitUpsell?: unknown;
}

export type CodexAccount =
  | { type: 'apiKey' }
  | { type: 'chatgpt'; email?: string | null; planType?: string | null; workspaceName?: string | null }
  | { type: 'amazonBedrock'; usesCodexManagedCredentials?: boolean }
  | { type: 'gcp' }
  | { type: string; [key: string]: unknown };

export interface GetAccountParams {
  refreshToken?: boolean;
}

export interface GetAccountResponse {
  account: CodexAccount | null;
  userId?: string | null;
  requiresOpenaiAuth: boolean;
}

export interface AccountRateLimitsUpdatedParams {
  rateLimits: RateLimitSnapshot;
}

// ─── Auth ──────────────────────────────────────────────────────

export interface GetAuthStatusParams {
  includeToken?: boolean | null;
  refreshToken?: boolean | null;
}

export interface GetAuthStatusResponse {
  authMethod?: 'apiKey' | 'chatgpt' | 'chatgptAuthTokens' | null;
  authToken?: string | null;
  requiresOpenaiAuth?: boolean | null;
}

// ─── Approval Requests (server → client) ───────────────────────

// New v2 approval decisions (shared by command execution and file change)
export type V2ApprovalDecision =
  | 'accept'
  | 'acceptForSession'
  /** Accept, and add the request's proposed prefix to the user's execpolicy so matching commands stop asking */
  | { acceptWithExecpolicyAmendment: { execpolicy_amendment: string[] } }
  | 'decline'
  | 'cancel';

/** @deprecated Use V2ApprovalDecision */
export type CommandExecutionApprovalDecision = V2ApprovalDecision;
/** @deprecated Use V2ApprovalDecision */
export type FileChangeApprovalDecision = V2ApprovalDecision;

// Legacy approval decision (kept for deprecated handlers)
export type ReviewDecision =
  | 'approved'
  | 'approved_for_session'
  | 'denied'
  | 'abort';

export interface ApplyPatchApprovalParams {
  conversationId: string;
  callId: string;
  fileChanges: Record<string, FileChange>;
  reason?: string | null;
  grantRoot?: string | null;
}

export interface ApplyPatchApprovalResponse {
  decision: ReviewDecision;
}

export interface ExecCommandApprovalParams {
  conversationId: string;
  callId: string;
  command: string[];
  cwd: string;
  reason?: string | null;
  parsedCmd?: ParsedCommand[];
}

export interface ExecCommandApprovalResponse {
  decision: ReviewDecision;
}

// New v2 approval requests
export interface CommandExecutionApprovalParams {
  threadId: string;
  turnId: string;
  itemId: string;
  approvalId?: string | null;
  kind?: 'command' | 'writeStdin';
  command?: string | null;
  commandActions?: unknown[] | null;
  cwd?: string | null;
  reason?: string | null;
  /** Command prefix Codex offers to allow from now on (e.g. ["npm", "test"]) */
  proposedExecpolicyAmendment?: string[] | null;
}

export interface ToolRequestUserInputOption {
  label: string;
  description: string;
}

export interface ToolRequestUserInputQuestion {
  id: string;
  header: string;
  question: string;
  options?: ToolRequestUserInputOption[] | null;
  isOther?: boolean;
  isSecret?: boolean;
}

export interface ToolRequestUserInputParams {
  threadId: string;
  turnId: string;
  itemId: string;
  questions: ToolRequestUserInputQuestion[];
  isBlocking: boolean;
  autoResolutionMs?: number | null;
}

export interface RequestPermissionProfile {
  fileSystem?: Record<string, unknown> | null;
  network?: Record<string, unknown> | null;
}

export interface PermissionsRequestApprovalParams {
  threadId: string;
  turnId: string;
  itemId: string;
  cwd: string;
  permissions: RequestPermissionProfile;
  reason?: string | null;
  startedAtMs: number;
}

export interface FileChangeApprovalParams {
  threadId: string;
  turnId: string;
  itemId: string;
  grantRoot?: string | null;
  reason?: string | null;
}

export interface ParsedCommand {
  [key: string]: unknown;
}

export interface FileChange {
  [key: string]: unknown;
}


// ─── Codex Slash Command RPC Params ───────────────────────────

export type ReviewTarget =
  | { type: 'uncommittedChanges' }
  | { type: 'baseBranch'; branch: string }
  | { type: 'commit'; sha: string; title: string | null }
  | { type: 'custom'; instructions: string };

export type ReviewDelivery = 'inline' | 'detached';

export interface ReviewStartParams {
  threadId: string;
  target: ReviewTarget;
  delivery?: ReviewDelivery | null;
}

export interface ThreadCompactStartParams {
  threadId: string;
}

export type ThreadGoalStatus = 'active' | 'paused' | 'blocked' | 'usageLimited' | 'budgetLimited' | 'complete';

export interface ThreadGoalSetParams {
  threadId: string;
  objective?: string | null;
  status?: ThreadGoalStatus | null;
  tokenBudget?: number | null;
}

export interface ThreadGoalGetParams {
  threadId: string;
}

export interface ThreadGoalClearParams {
  threadId: string;
}

export interface ThreadGoal {
  threadId: string;
  objective: string;
  status: ThreadGoalStatus;
  tokenBudget: number | null;
  tokensUsed: number;
  timeUsedSeconds: number;
  createdAt: number;
  updatedAt: number;
}

export interface ThreadGoalGetResponse {
  goal: ThreadGoal | null;
}

// ─── Token Usage ───────────────────────────────────────────────

export interface TokenUsageBreakdown {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
}

export interface ThreadTokenUsage {
  last: TokenUsageBreakdown;
  total: TokenUsageBreakdown;
  modelContextWindow?: number | null;
}

// ─── Constants ─────────────────────────────────────────────────

/** Well-known JSON-RPC method names (v2 — thread/turn model) */
export const Methods = {
  // Client → Server
  INITIALIZE: 'initialize',
  INITIALIZED: 'initialized',
  THREAD_START: 'thread/start',
  THREAD_RESUME: 'thread/resume',
  THREAD_FORK: 'thread/fork',
  THREAD_INJECT_ITEMS: 'thread/inject_items',
  THREAD_UNSUBSCRIBE: 'thread/unsubscribe',
  THREAD_TURNS_LIST: 'thread/turns/list',
  TURN_START: 'turn/start',
  TURN_INTERRUPT: 'turn/interrupt',
  TURN_STEER: 'turn/steer',
  REVIEW_START: 'review/start',
  THREAD_COMPACT_START: 'thread/compact/start',
  THREAD_NAME_SET: 'thread/name/set',
  THREAD_GOAL_SET: 'thread/goal/set',
  THREAD_GOAL_GET: 'thread/goal/get',
  THREAD_GOAL_CLEAR: 'thread/goal/clear',
  ACCOUNT_READ: 'account/read',
  ACCOUNT_RATE_LIMITS_READ: 'account/rateLimits/read',
  GET_AUTH_STATUS: 'getAuthStatus',

  // Server → Client (legacy approval requests — deprecated but still sent)
  APPLY_PATCH_APPROVAL: 'applyPatchApproval',
  EXEC_COMMAND_APPROVAL: 'execCommandApproval',

  // Server → Client (v2 approval requests)
  COMMAND_EXECUTION_APPROVAL: 'item/commandExecution/requestApproval',
  FILE_CHANGE_APPROVAL: 'item/fileChange/requestApproval',
  TOOL_REQUEST_USER_INPUT: 'item/tool/requestUserInput',
  PERMISSIONS_APPROVAL: 'item/permissions/requestApproval',
  MCP_ELICITATION: 'mcpServer/elicitation/request',
  TOOL_CALL: 'item/tool/call',

  // Server notifications (v2)
  NOTIFY_THREAD_STARTED: 'thread/started',
  NOTIFY_THREAD_STATUS_CHANGED: 'thread/status/changed',
  NOTIFY_THREAD_CLOSED: 'thread/closed',
  NOTIFY_THREAD_NAME_UPDATED: 'thread/name/updated',
  NOTIFY_THREAD_SETTINGS_UPDATED: 'thread/settings/updated',
  NOTIFY_THREAD_TOKEN_USAGE: 'thread/tokenUsage/updated',
  NOTIFY_THREAD_COMPACTED: 'thread/compacted',
  NOTIFY_THREAD_GOAL_UPDATED: 'thread/goal/updated',
  NOTIFY_THREAD_GOAL_CLEARED: 'thread/goal/cleared',
  NOTIFY_TURN_STARTED: 'turn/started',
  NOTIFY_TURN_COMPLETED: 'turn/completed',
  NOTIFY_TURN_DIFF: 'turn/diff/updated',
  NOTIFY_TURN_PLAN: 'turn/plan/updated',
  NOTIFY_ITEM_STARTED: 'item/started',
  NOTIFY_ITEM_COMPLETED: 'item/completed',
  NOTIFY_AGENT_MESSAGE_DELTA: 'item/agentMessage/delta',
  NOTIFY_COMMAND_OUTPUT_DELTA: 'item/commandExecution/outputDelta',
  NOTIFY_FILE_CHANGE_DELTA: 'item/fileChange/outputDelta',
  NOTIFY_REASONING_DELTA: 'item/reasoning/textDelta',
  NOTIFY_REASONING_SUMMARY_DELTA: 'item/reasoning/summaryTextDelta',
  NOTIFY_REASONING_SUMMARY_ADDED: 'item/reasoning/summaryPartAdded',
  NOTIFY_PLAN_DELTA: 'item/plan/delta',
  NOTIFY_MCP_PROGRESS: 'item/mcpToolCall/progress',
  NOTIFY_ERROR: 'error',
  NOTIFY_WARNING: 'warning',
  NOTIFY_GUARDIAN_WARNING: 'guardianWarning',
  NOTIFY_HOOK_STARTED: 'hook/started',
  NOTIFY_HOOK_COMPLETED: 'hook/completed',
  NOTIFY_AUTO_REVIEW_STARTED: 'item/autoApprovalReview/started',
  NOTIFY_AUTO_REVIEW_COMPLETED: 'item/autoApprovalReview/completed',
  NOTIFY_STRICT_REVIEW_REQUIRED: 'autoApprovalReview/strictReviewRequired',
  NOTIFY_ACCOUNT_RATE_LIMITS: 'account/rateLimits/updated',
  NOTIFY_DEPRECATION: 'deprecationNotice',
  NOTIFY_CONFIG_WARNING: 'configWarning',
} as const;
