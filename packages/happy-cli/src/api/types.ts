import type { QoderBuild } from '@/qoder/constants';
import { z } from 'zod'
import { UsageSchema } from '@/claude/types'
import {
  ApiUpdateMachineStateSchema as WireApiUpdateMachineStateSchema,
  ApiUpdateNewMessageSchema as WireApiUpdateNewMessageSchema,
  ApiUpdateSessionStateSchema as WireApiUpdateSessionStateSchema,
  SessionMessageContentSchema as WireSessionMessageContentSchema,
  SessionMessageSchema as WireSessionMessageSchema,
  UpdateSchema as WireUpdateSchema,
  createEnvelope,
  messageAttachmentSchema,
  type PendingSteerAck,
  type PendingSteerResult,
} from 'happy-wire'
import type {
  ApiUpdateMachineState as WireApiUpdateMachineState,
  ApiUpdateNewMessage as WireApiUpdateNewMessage,
  ApiUpdateSessionState as WireApiUpdateSessionState,
  BotLifecycleDigest,
  BotLifecycleEventType,
  BotRunMode,
  SessionMessage as WireSessionMessage,
  SessionMessageContent as WireSessionMessageContent,
  SessionEnvelope,
  SessionEvent,
  SessionRole,
  Update as WireUpdate,
  PermissionMode as WirePermissionMode,
} from 'happy-wire'

// Re-export shared wire protocol types from happy-wire
export type {
  SessionEnvelope,
  SessionEvent,
  SessionRole,
}
export { createEnvelope }

/**
 * Permission mode type - agent-specific values supported by Claude, Codex, and Gemini.
 * Must match MessageMetaSchema.permissionMode enum values.
 */
export type PermissionMode = WirePermissionMode

/**
 * Usage data type from Claude
 */
export type Usage = z.infer<typeof UsageSchema>

/**
 * Base message content structure for encrypted messages
 */
export const SessionMessageContentSchema = WireSessionMessageContentSchema
export type SessionMessageContent = WireSessionMessageContent

/**
 * Update body for new messages
 */
export const UpdateBodySchema = WireApiUpdateNewMessageSchema
export type UpdateBody = WireApiUpdateNewMessage

export const UpdateSessionBodySchema = WireApiUpdateSessionStateSchema
export type UpdateSessionBody = WireApiUpdateSessionState

/**
 * Update body for machine updates
 */
export const UpdateMachineBodySchema = WireApiUpdateMachineStateSchema
export type UpdateMachineBody = WireApiUpdateMachineState

/**
 * Update event from server
 */
export const UpdateSchema = WireUpdateSchema
export type Update = WireUpdate

/**
 * Socket events from server to client
 */
export interface ServerToClientEvents {
  update: (data: Update) => void
  'rpc-request': (data: { method: string, params: string }, callback: (response: string) => void) => void
  'rpc-registered': (data: { method: string }) => void
  'rpc-unregistered': (data: { method: string }) => void
  'rpc-error': (data: { type: string, error: string }) => void
  ephemeral: (data:
    | { type: 'activity', id: string, active: boolean, activeAt: number, thinking: boolean }
    | { type: 'message-syncing', id: string, count: number }
    | { type: 'message-synced', id: string, count: number }
    | { type: 'message-errored', id: string, error: string }
    | { type: 'message-delivery-error', sid: string, messageId: string, localId?: string | null, error: string }
    | { type: 'message-delivery-cleared', sid: string, messageId: string, localId?: string | null }
    | { type: 'machine-activity', id: string, active: boolean, activeAt: number }
    | { type: 'usage', id: string, key: string, tokens: Record<string, number>, cost: Record<string, number>, timestamp: number }
    | { type: 'machine-status', machineId: string, online: boolean, timestamp: number }
    | {
      type: 'bot-wakeup',
      botId: string,
      hostMachineId: string | null,
      homeSessionId: string | null,
      reason: 'lifecycle' | 'item_event' | 'soft_takeover' | 'manual',
      digests: BotLifecycleDigest[],
      itemEvents?: Array<{ itemId: string; eventId: string; kind: string }>,
    }
  ) => void
  auth: (data: { success: boolean, user: string }) => void
  error: (data: { message: string }) => void
  'pending-steer': (data: unknown, callback: (ack: PendingSteerAck) => void) => void
}


/**
 * Socket events from client to server
 */
export interface ClientToServerEvents {
  message: (data: { sid: string, message: any, localId?: string }) => void
  'message-receipt': (data: {
    sid: string
    messageId: string
    localId?: string | null
    ok: boolean
    error?: string
  }) => void
  'message-batch': (data: { sid: string, messages: { message: string, localId?: string | null }[], mode?: 'replace' | 'append' }, callback: (response: { result: 'success' | 'error', inserted?: number }) => void) => void
  'session-alive': (data: {
    sid: string;
    time: number;
    thinking: boolean;
    mode?: 'local' | 'remote';
    hasBlockingBackgroundWork?: boolean;
  }) => void
  'session-lifecycle': (data: {
    sid: string;
    event: BotLifecycleEventType;
    seq?: number;
    hasBlockingBackgroundWork?: boolean;
    originBotId?: string | null;
    summaryHint?: string;
  }) => void
  'session-end': (data: { sid: string, time: number }) => void,
  'pending-steer-result': (data: PendingSteerResult) => void,
  'update-metadata': (data: { sid: string, expectedVersion: number, metadata: string }, cb: (answer: {
    result: 'error'
  } | {
    result: 'version-mismatch'
    version: number,
    metadata: string
  } | {
    result: 'success',
    version: number,
    metadata: string
  }) => void) => void,
  'update-capabilities': (data: { sid: string, expectedVersion: number, payload: string }, cb: (answer: {
    result: 'error'
  } | {
    result: 'version-mismatch'
    version: number,
    payload: string | null
  } | {
    result: 'success',
    version: number,
    payload: string
  }) => void) => void,
  'update-state': (data: { sid: string, expectedVersion: number, agentState: string | null }, cb: (answer: {
    result: 'error'
  } | {
    result: 'version-mismatch'
    version: number,
    agentState: string | null
  } | {
    result: 'success',
    version: number,
    agentState: string | null
  }) => void) => void,
  'ping': (callback: () => void) => void
  'rpc-register': (data: { method: string }) => void
  'rpc-unregister': (data: { method: string }) => void
  // A daemon answers plaintext params in plaintext, which is how another machine's RPC is called
  'rpc-call': (data: { method: string, params: string | Record<string, unknown> }, callback: (response: {
    ok: boolean
    result?: unknown
    error?: string
  }) => void) => void
  'usage-report': (data: {
    key: string
    sessionId: string
    tokens: {
      total: number
      [key: string]: number
    }
    cost: {
      total: number
      [key: string]: number
    }
  }, callback?: (response: { success: boolean; error?: string }) => void) => void
}

/**
 * Session information
 */
export type Session = {
  id: string,
  seq: number,
  encryptionKey: Uint8Array;
  encryptionVariant: 'legacy' | 'dataKey';
  metadata: Metadata,
  metadataVersion: number,
  agentState: AgentState | null,
  agentStateVersion: number,
}

/**
 * Machine metadata - static information (rarely changes)
 */
export const MachineMetadataSchema = z.object({
  host: z.string(),
  platform: z.string(),
  happyCliVersion: z.string(),
  homeDir: z.string(),
  happyHomeDir: z.string(),
  happyLibDir: z.string(),
  displayName: z.string().optional(),
})

export type MachineMetadata = z.infer<typeof MachineMetadataSchema>

/**
 * Daemon state - dynamic runtime information (frequently updated)
 */
export const DaemonStateSchema = z.object({
  status: z.union([
    z.enum(['running', 'shutting-down']),
    z.string() // Forward compatibility
  ]),
  pid: z.number().optional(),
  httpPort: z.number().optional(),
  startedAt: z.number().optional(),
  shutdownRequestedAt: z.number().optional(),
  shutdownSource:
    z.union([
      z.enum(['mobile-app', 'cli', 'os-signal', 'unknown']),
      z.string() // Forward compatibility
    ]).optional(),
  cliUpdate: z.object({
    state: z.union([
      z.enum(['idle', 'queued', 'installing', 'failed']),
      z.string() // Forward compatibility
    ]),
    // Latest published version, from the last successful check
    latestVersion: z.string().optional(),
    checkedAt: z.number().optional(),
    // The version being installed, or whose install failed
    targetVersion: z.string().optional(),
    error: z.string().optional(),
  }).optional(),
  // The agent CLIs installed on this machine, with their updates (daemon/agentCliUpdater.ts)
  agentClis: z.array(z.object({
    agent: z.string(),
    version: z.string().optional(),
    // Latest published version, when the CLI's can be looked up
    latestVersion: z.string().optional(),
    // Updates itself in the background (Claude Code, Antigravity)
    // The daemon can run the update; `manualCommand`, when known, is what to run by hand otherwise or
    // when the daemon's update fails
    updatable: z.boolean().optional(),
    manualCommand: z.string().optional(),
    state: z.union([
      z.enum(['idle', 'queued', 'installing', 'failed']),
      z.string() // Forward compatibility
    ]),
    error: z.string().optional(),
  })).optional()
})

export type CliUpdateStatus = NonNullable<z.infer<typeof DaemonStateSchema>['cliUpdate']>

export type AgentCliStatus = NonNullable<z.infer<typeof DaemonStateSchema>['agentClis']>[number]

export type DaemonState = z.infer<typeof DaemonStateSchema>

export type Machine = {
  id: string,
  encryptionKey: Uint8Array;
  encryptionVariant: 'legacy' | 'dataKey';
  metadata: MachineMetadata,
  metadataVersion: number,
  daemonState: DaemonState | null,
  daemonStateVersion: number,
}

/**
 * Session message from API
 */
export const SessionMessageSchema = WireSessionMessageSchema
export type SessionMessage = WireSessionMessage

/**
 * Message metadata schema
 */
export const MessageMetaSchema = z.object({
  sentFrom: z.string().optional(), // Source identifier
  permissionMode: z.enum(['default', 'acceptEdits', 'auto', 'bypassPermissions', 'plan', 'read-only', 'on-failure', 'full-auto', 'auto_edit', 'yolo']).optional(), // Permission mode for this message
  model: z.string().nullable().optional(), // Model name for this message (null = reset)
  reasoningEffort: z.string().nullable().optional(), // Reasoning effort for this message (null = reset)
  contextWindow: z.number().int().positive().nullable().optional(), // Context window in tokens for this message (Claude, Qoder; null = the agent's own)
  fallbackModel: z.string().nullable().optional(), // Fallback model for this message (null = reset)
  customSystemPrompt: z.string().nullable().optional(), // Custom system prompt for this message (null = reset)
  appendSystemPrompt: z.string().nullable().optional(), // Append to system prompt for this message (null = reset)
  allowedTools: z.array(z.string()).nullable().optional(), // Allowed tools for this message (null = reset)
  disallowedTools: z.array(z.string()).nullable().optional(), // Disallowed tools for this message (null = reset)
  attachments: z.array(messageAttachmentSchema).optional(), // Files the user attached, already on this machine
  suppressThinking: z.boolean().optional(), // The sending device asked this turn's thinking stay off the server; absent = upload it
  turn: z.string().optional() // The Claude turn an agent message went out under (see ApiSession.turn)
})

export type MessageMeta = z.infer<typeof MessageMetaSchema>

/**
 * API response types
 */
export const CreateSessionResponseSchema = z.object({
  session: z.object({
    id: z.string(),
    tag: z.string(),
    seq: z.number(),
    createdAt: z.number(),
    updatedAt: z.number(),
    metadata: z.string(),
    metadataVersion: z.number(),
    agentState: z.string().nullable(),
    agentStateVersion: z.number(),
    botDataKey: z.string().nullable().optional(),
  })
})

export type CreateSessionResponse = z.infer<typeof CreateSessionResponseSchema>

export const ImageContentSchema = z.object({
    type: z.literal('image'),
    url: z.string(),
    width: z.number(),
    height: z.number(),
    mimeType: z.string(),
    thumbhash: z.string().optional(),
});

export type ImageContent = z.infer<typeof ImageContentSchema>;

export const UserMessageSchema = z.object({
    role: z.literal('user'),
    content: z.union([
        z.object({
            type: z.literal('text'),
            text: z.string(),
        }),
        z.object({
            type: z.literal('mixed'),
            text: z.string(),
            images: z.array(ImageContentSchema),
        }),
    ]),
    localKey: z.string().optional(),
    meta: MessageMetaSchema.optional(),
});

export type UserMessage = z.infer<typeof UserMessageSchema>

export const AgentMessageSchema = z.object({
  role: z.literal('agent'),
  content: z.object({
    type: z.literal('output'),
    data: z.any()
  }),
  meta: MessageMetaSchema.optional()
})

export type AgentMessage = z.infer<typeof AgentMessageSchema>

export const MessageContentSchema = z.union([UserMessageSchema, AgentMessageSchema])

export type MessageContent = z.infer<typeof MessageContentSchema>

export const SessionCapabilitiesSchema = z.object({
  tools: z.array(z.string()).optional(),
  slashCommands: z.array(z.string()).optional(),
  slashCommandMetadata: z.array(z.object({
    name: z.string(),
    description: z.string().optional(),
    kind: z.enum(['command', 'skill']),
    scope: z.enum(['REPO', 'USER', 'PLUGIN', 'SYSTEM']).optional(),
    source: z.string().optional(),
  })).optional(),
  skills: z.array(z.object({
    name: z.string(),
    description: z.string(),
    scope: z.enum(['REPO', 'USER', 'PLUGIN', 'ADMIN', 'SYSTEM']),
    path: z.string(),
    displayName: z.string().optional(),
    shortDescription: z.string().optional(),
    plugin: z.string().optional(),
    source: z.string().optional(),
  })).optional(),
  /** The agent can take a queued message into the running turn without interrupting it ("插话") */
  canSteer: z.boolean().optional(),
})

export type SessionCapabilities = z.infer<typeof SessionCapabilitiesSchema>

export type Metadata = {
  path: string,
  host: string,
  version?: string,
  name?: string,
  os?: string,
  model?: string,
  reasoningEffort?: string,
  // ACP session configuration metadata
  models?: Array<{
    code: string,
    value: string,
    group?: string,
    description?: string | null,
  }>,
  currentModelCode?: string,
  operatingModes?: Array<{
    code: string,
    value: string,
    description?: string | null,
  }>,
  currentOperatingModeCode?: string,
  thoughtLevels?: Array<{
    code: string,
    value: string,
    description?: string | null,
  }>,
  currentThoughtLevelCode?: string,
  inPlanMode?: boolean, // Qoder's plan mode, which stands apart from its permission mode
  summary?: {
    text: string,
    updatedAt: number
  },
  summaryPinned?: boolean,
  machineId?: string,
  // A resumed or copied session's history, sent in after the session is created: pending until the
  // backfill has ended, while the app's composer reads "loading…" instead of "online"
  historyBackfill?: 'pending' | 'done',
  claudeSessionId?: string, // Claude Code session ID
  codexSessionId?: string,
  qoderSessionId?: string, // Qoder ACP session id, restored with session/load
  qoderBuild?: QoderBuild, // Qoder or Qoder CN: which build (and config directory) the session runs on
  antigravitySessionId?: string, // Antigravity ACP session id, restored with session/load
  deepseekSessionId?: string, // DeepSeek Harness ACP session id, restored with session/resume
  tools?: string[],
  slashCommands?: string[],
  slashCommandMetadata?: Array<{
    name: string,
    description?: string,
    kind: 'command' | 'skill',
    scope?: 'REPO' | 'USER' | 'PLUGIN' | 'SYSTEM',
    source?: string,
  }>,
  skills?: Array<{
    name: string,
    description: string,
    scope: 'REPO' | 'USER' | 'PLUGIN' | 'ADMIN' | 'SYSTEM',
    path: string,
    displayName?: string,
    shortDescription?: string,
    plugin?: string,
    source?: string,
  }>,
  homeDir: string,
  happyHomeDir: string,
  happyLibDir: string,
  happyToolsDir: string,
  startedFromDaemon?: boolean,
  hostPid?: number,
  startedBy?: 'daemon' | 'terminal',
  // Lifecycle state management
  lifecycleState?: 'running' | 'archiveRequested' | 'archived' | string,
  lifecycleStateSince?: number,
  archivedBy?: string,
  archiveReason?: string,
  flavor?: string,
  // Worktree metadata
  isWorktree?: boolean,
  worktreeBasePath?: string,
  worktreeBranchName?: string,
  worktreePrUrl?: string,
  reviewOfSessionId?: string,
  /** Present when this session serves as an Account-Level Bot's home session or scheduled bot run */
  bot?: {
    botId: string,
    botSlug: string,
    runMode?: BotRunMode,
  },
  workspaceRepos?: Array<{
    repoId?: string;
    path: string;
    basePath: string;
    branchName: string;
    targetBranch?: string;
    prUrl?: string;
    displayName?: string;
  }>;
  workspacePath?: string,
  sessionIcon?: string,
  externalContext?: {
    source: string;
    sourceUrl?: string;
    resourceType: string;
    resourceId: string;
    title: string;
    deepLink?: string;
    extra?: Record<string, unknown>;
  },
  scheduledTask?: {
    taskId: string;
    runId: string;
    taskTitle?: string;
  },
};

export type AgentState = {
  controlledByUser?: boolean | null | undefined
  // Effective context window reported by the agent (Claude: honours /autocompact and autoCompactWindow)
  contextWindowSize?: number | null
  taskCompleted?: number | null | undefined
  requests?: {
    [id: string]: {
      tool: string,
      arguments: any,
      createdAt: number
    }
  }
  completedRequests?: {
    [id: string]: {
      tool: string,
      createdAt: number,
      completedAt: number,
      status: 'canceled' | 'denied' | 'approved',
      reason?: string,
      mode?: PermissionMode,
      decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort',
      allowedTools?: string[]
    }
  }
}
