import * as z from 'zod';
import { SessionAccountUsageCapabilitiesShape } from './accountQuota';

/**
 * Native side-question execution strategy advertised by the agent session.
 * - `'cache-safe'`: Claude Code's native `side_question` control request (no tools, prompt-cache safe, never persisted).
 * - `'ephemeral-fork'`: Codex App-Server's in-memory `thread/fork` (`ephemeral: true`, `excludeTurns: true`) with `<side_conversation>` read-only guardrails.
 */
export const SideQuestionModeSchema = z.enum(['cache-safe', 'ephemeral-fork']);
export type SideQuestionMode = z.infer<typeof SideQuestionModeSchema>;

export const SessionSlashCommandMetadataSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  argumentHint: z.string().optional(),
  supportsArguments: z.boolean().optional(),
  kind: z.enum(['command', 'skill']),
  scope: z.enum(['REPO', 'USER', 'PLUGIN', 'SYSTEM']).optional(),
  source: z.string().optional(),
});
export type SessionSlashCommandMetadata = z.infer<typeof SessionSlashCommandMetadataSchema>;

export const SessionSkillMetadataSchema = z.object({
  name: z.string(),
  description: z.string(),
  scope: z.enum(['REPO', 'USER', 'PLUGIN', 'ADMIN', 'SYSTEM']),
  path: z.string(),
  displayName: z.string().optional(),
  shortDescription: z.string().optional(),
  plugin: z.string().optional(),
  source: z.string().optional(),
});
export type SessionSkillMetadata = z.infer<typeof SessionSkillMetadataSchema>;

/**
 * Shared SessionCapabilities schema synchronized between happy-cli and happy-app.
 */
export const SessionCapabilitiesSchema = z.object({
  tools: z.array(z.string()).optional(),
  slashCommands: z.array(z.string()).optional(),
  slashCommandMetadata: z.array(SessionSlashCommandMetadataSchema).optional(),
  skills: z.array(SessionSkillMetadataSchema).optional(),
  /** The agent can take a queued message into the running turn without interrupting it ("插话") */
  canSteer: z.boolean().optional(),
  ...SessionAccountUsageCapabilitiesShape,
  /** Whether the agent natively supports isolated `/btw` (`/side`) side questions */
  supportsSideQuestion: z.boolean().optional(),
  /** Native execution mode used for side questions when `supportsSideQuestion` is true */
  sideQuestionMode: SideQuestionModeSchema.optional(),
});
export type SessionCapabilities = z.infer<typeof SessionCapabilitiesSchema>;

// ─── Side Question Session RPCs ────────────────────────────────

export const SIDE_QUESTION_ASK_RPC = 'sideQuestionAsk';
export const SIDE_QUESTION_POLL_RPC = 'sideQuestionPoll';
export const SIDE_QUESTION_CANCEL_RPC = 'sideQuestionCancel';
export const SIDE_QUESTION_CLOSE_RPC = 'sideQuestionClose';

export const SideQuestionErrorCodeSchema = z.enum([
  'side_question_busy',
  'side_question_cancelled',
  'unsupported',
  'no_conversation',
  'invalid_request',
  'not_found',
  'failed',
]);
export type SideQuestionErrorCode = z.infer<typeof SideQuestionErrorCodeSchema>;

export const SideQuestionHistoryItemSchema = z.object({
  question: z.string(),
  response: z.string(),
});
export type SideQuestionHistoryItem = z.infer<typeof SideQuestionHistoryItemSchema>;

export const SideQuestionProgressEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('started'),
    seq: z.number().int().nonnegative(),
    timestamp: z.number(),
  }),
  z.object({
    type: z.literal('api_retry'),
    seq: z.number().int().nonnegative(),
    timestamp: z.number(),
    attempt: z.number().int().positive().optional(),
    maxRetries: z.number().int().positive().optional(),
    retryDelayMs: z.number().nonnegative().optional(),
    error: z.string().optional(),
  }),
  z.object({
    type: z.literal('delta'),
    seq: z.number().int().nonnegative(),
    timestamp: z.number(),
    delta: z.string(),
  }),
]);
export type SideQuestionProgressEvent = z.infer<typeof SideQuestionProgressEventSchema>;

export const SideQuestionAskRequestSchema = z.object({
  requestId: z.string().min(1).max(128).optional(),
  question: z.string().trim().min(1),
  history: z.array(SideQuestionHistoryItemSchema).optional(),
  /** Max milliseconds the RPC waits before returning a running snapshot (kept under server RPC timeout). */
  waitMs: z.number().int().min(0).max(25_000).optional(),
});
export type SideQuestionAskRequest = z.infer<typeof SideQuestionAskRequestSchema>;

export const SideQuestionPollRequestSchema = z.object({
  requestId: z.string().min(1).max(128),
  afterSeq: z.number().int().nonnegative().optional(),
  waitMs: z.number().int().min(0).max(25_000).optional(),
});
export type SideQuestionPollRequest = z.infer<typeof SideQuestionPollRequestSchema>;

export const SideQuestionAskResponseSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('running'),
    requestId: z.string(),
    seq: z.number().int().nonnegative(),
    partialResponse: z.string().optional(),
    progress: z.array(SideQuestionProgressEventSchema).optional(),
  }),
  z.object({
    status: z.literal('completed'),
    requestId: z.string(),
    seq: z.number().int().nonnegative(),
    response: z.string(),
    synthetic: z.boolean().optional(),
    progress: z.array(SideQuestionProgressEventSchema).optional(),
  }),
  z.object({
    status: z.literal('cancelled'),
    requestId: z.string().optional(),
    code: z.literal('side_question_cancelled'),
    error: z.string().optional(),
  }),
  z.object({
    status: z.literal('error'),
    requestId: z.string().optional(),
    code: SideQuestionErrorCodeSchema,
    error: z.string(),
  }),
]);
export type SideQuestionAskResponse = z.infer<typeof SideQuestionAskResponseSchema>;

export const SideQuestionCancelRequestSchema = z.object({
  requestId: z.string().min(1).max(128).optional(),
});
export type SideQuestionCancelRequest = z.infer<typeof SideQuestionCancelRequestSchema>;

export const SideQuestionCancelResponseSchema = z.object({
  ok: z.boolean(),
  cancelled: z.boolean(),
  requestId: z.string().optional(),
  code: SideQuestionErrorCodeSchema.optional(),
  error: z.string().optional(),
});
export type SideQuestionCancelResponse = z.infer<typeof SideQuestionCancelResponseSchema>;

export const SideQuestionCloseRequestSchema = z.object({
  reason: z.string().optional(),
}).optional();
export type SideQuestionCloseRequest = z.infer<typeof SideQuestionCloseRequestSchema>;

export const SideQuestionCloseResponseSchema = z.object({
  ok: z.boolean(),
  closed: z.boolean(),
});
export type SideQuestionCloseResponse = z.infer<typeof SideQuestionCloseResponseSchema>;
