import { z } from 'zod';
import { messageAttachmentSchema, peerMessageSourceSchema, sharedImageSchema, subsessionCallbackMetaSchema } from 'happy-wire';

// Shared message metadata schema
export const MessageMetaSchema = z.object({
    sentFrom: z.string().optional(), // Source identifier
    permissionMode: z.enum(['default', 'acceptEdits', 'auto', 'bypassPermissions', 'plan', 'read-only', 'on-failure', 'full-auto', 'auto_edit', 'yolo']).optional().catch(undefined), // Permission mode for this message; one no longer offered is dropped rather than the message
    model: z.string().nullable().optional(), // Model name for this message (null = reset)
    reasoningEffort: z.string().nullable().optional(), // Reasoning effort for this message (null = reset)
    contextWindow: z.number().nullable().optional(), // Context window in tokens for this message (Claude, Qoder; null = the agent's own)
    fallbackModel: z.string().nullable().optional(), // Fallback model for this message (null = reset)
    customSystemPrompt: z.string().nullable().optional(), // Custom system prompt for this message (null = reset)
    appendSystemPrompt: z.string().nullable().optional(), // Append to system prompt for this message (null = reset)
    allowedTools: z.array(z.string()).nullable().optional(), // Allowed tools for this message (null = reset)
    disallowedTools: z.array(z.string()).nullable().optional(), // Disallowed tools for this message (null = reset)
    displayText: z.string().optional(), // Optional text to display in UI instead of actual message text
    attachments: z.array(messageAttachmentSchema).optional(), // Files attached to a user message, already on the session's machine
    sharedImages: z.array(sharedImageSchema).optional().catch(undefined), // Local images an agent's reply embeds, granted by the CLI and fetched from the machine
    isCompactSummary: z.boolean().optional(), // Claude Code's post-compaction summary record; the list shows it, the minimap leaves it off the rail
    suppressThinking: z.boolean().optional(), // Tells the CLI to keep this turn's thinking off the server; absent = upload it
    turn: z.string().optional(), // The Claude turn an agent message went out under; a new one with no prompt is Claude resuming on its own
    peerSource: peerMessageSourceSchema.optional().catch(undefined), // Provenance metadata when delivered from another Happy session via CLI
    subsessionCallback: subsessionCallbackMetaSchema.optional().catch(undefined), // Provenance metadata when parent receives a subsession callback
});

export type MessageMeta = z.infer<typeof MessageMetaSchema>;
