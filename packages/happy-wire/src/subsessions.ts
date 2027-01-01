import * as z from 'zod';

/**
 * Maximum nesting depth for first-class subsessions:
 * depth 0 = normal root session
 * depth 1 = child subsession
 * depth 2 = grandchild subsession
 */
export const SUBSESSION_MAX_DEPTH = 2;

export const SubsessionStatusSchema = z.enum(['running', 'awaiting_approval', 'completed', 'failed', 'stopped', 'archived']);
export type SubsessionStatus = z.infer<typeof SubsessionStatusSchema>;

export const SubsessionCallbackStatusSchema = z.enum(['awaiting_approval', 'completed', 'failed', 'stopped']);
export type SubsessionCallbackStatus = z.infer<typeof SubsessionCallbackStatusSchema>;

/**
 * End-to-end encrypted subsession metadata stored inside `session.metadata.subsession`.
 */
export const SessionSubsessionMetadataSchema = z.object({
  parentSessionId: z.string().min(1),
  rootSessionId: z.string().min(1).optional(),
  depth: z.number().int().min(1).max(SUBSESSION_MAX_DEPTH).default(1),
  batchId: z.string().min(1).optional(),
  batchSize: z.number().int().min(1).max(32).optional(),
  autoCallback: z.boolean().default(true),
  status: SubsessionStatusSchema.optional(),
  lastEndedAt: z.number().int().nonnegative().optional(),
  lastError: z.string().max(1000).optional(),
});
export type SessionSubsessionMetadata = z.infer<typeof SessionSubsessionMetadataSchema>;

export const SubsessionBatchProgressSchema = z.object({
  batchId: z.string().min(1),
  total: z.number().int().min(1),
  completed: z.number().int().min(0),
  failed: z.number().int().min(0),
  stopped: z.number().int().min(0),
  running: z.number().int().min(0),
});
export type SubsessionBatchProgress = z.infer<typeof SubsessionBatchProgressSchema>;

/**
 * Wire representation of a subsession completion callback returned by the server ledger.
 * `sealedSummary` is E2EE-encrypted with the account orchestrator key so the server stays zero-knowledge.
 */
export const SubsessionCallbackItemSchema = z.object({
  subsessionId: z.string().min(1),
  parentSessionId: z.string().min(1),
  batchId: z.string().min(1).nullable().optional(),
  status: SubsessionCallbackStatusSchema,
  sealedSummary: z.string().nullable().optional(),
  endedAt: z.string().min(1),
  batchProgress: SubsessionBatchProgressSchema.nullable().optional(),
});
export type SubsessionCallbackItem = z.infer<typeof SubsessionCallbackItemSchema>;

/**
 * Clean display provenance attached to parent user messages created from a subsession callback.
 * Allows App UI to render a clean callback chip/card while the agent still sees the full structured fence.
 */
export const subsessionCallbackMetaSchema = z.object({
  subsessionId: z.string().min(1),
  subsessionTitle: z.string().nullable().optional(),
  status: SubsessionCallbackStatusSchema,
  batchId: z.string().nullable().optional(),
  batchCompleted: z.number().int().nonnegative().optional(),
  batchTotal: z.number().int().positive().optional(),
});
export type SubsessionCallbackMeta = z.infer<typeof subsessionCallbackMetaSchema>;
