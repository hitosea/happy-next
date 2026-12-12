import * as z from 'zod';
import { PermissionModeSchema } from './permissionModes';
import { messageAttachmentSchema } from './fileUpload';
import { sharedImageSchema } from './sharedFile';
import { subsessionCallbackMetaSchema } from './subsessions';

export const peerMessageSourceSchema = z.object({
  sessionId: z.string(),
  title: z.string().nullable().optional(),
  machineId: z.string().nullable().optional(),
  depth: z.number().int().positive().optional(),
  maxDepth: z.number().int().positive().optional(),
});
export type PeerMessageSource = z.infer<typeof peerMessageSourceSchema>;

export const MessageMetaSchema = z.object({
  sentFrom: z.string().optional(),
  permissionMode: PermissionModeSchema.optional(),
  model: z.string().nullable().optional(),
  fallbackModel: z.string().nullable().optional(),
  reasoningEffort: z.string().nullable().optional(),
  contextWindow: z.number().int().positive().nullable().optional(),
  customSystemPrompt: z.string().nullable().optional(),
  appendSystemPrompt: z.string().nullable().optional(),
  allowedTools: z.array(z.string()).nullable().optional(),
  disallowedTools: z.array(z.string()).nullable().optional(),
  displayText: z.string().optional(),
  attachments: z.array(messageAttachmentSchema).optional(),
  /** Local images an agent message embeds in Markdown, described by the CLI that granted them. */
  sharedImages: z.array(sharedImageSchema).optional(),
  /** Provenance metadata when a user message was delivered from another Happy session via CLI. */
  peerSource: peerMessageSourceSchema.optional(),
  /** Provenance metadata when a parent session receives an automatic subsession completion callback. */
  subsessionCallback: subsessionCallbackMetaSchema.optional(),
});
export type MessageMeta = z.infer<typeof MessageMetaSchema>;
