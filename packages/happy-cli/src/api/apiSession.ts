import { notifyDaemonScheduledRunActivity, notifyDaemonScheduledRunSettled, stopDaemonSession } from '@/daemon/controlClient';
import { readHibernatedSessionSnapshot, readPersistentResumeSnapshot, recordPersistentResumeSnapshot } from '@/daemon/hibernatedSessions';
import { pickLatestNativeSessionId, readSessionBinding, recordSessionBinding } from '@/daemon/sessionBinding';
import { hostname } from 'node:os';
import { reportWithRetry } from '@/daemon/orchestratorShell';
import { logger } from '@/ui/logger'
import { EventEmitter } from 'node:events'
import { io, Socket } from 'socket.io-client'
import { AgentState, ClientToServerEvents, MessageContent, Metadata, ServerToClientEvents, Session, SessionCapabilities, SessionCapabilitiesSchema, Update, UserMessage, UserMessageSchema, Usage } from './types'
import { decodeBase64, decrypt, encodeBase64, encrypt } from './encryption';
import { backoff, delay } from '@/utils/time';
import { configuration } from '@/configuration';
import { RawJSONLines } from '@/claude/types';
import { randomUUID } from 'node:crypto';
import { AsyncLock } from '@/utils/lock';
import { InvalidateSync } from '@/utils/sync';
import axios from 'axios';
import {
    INPUT_TRIMMABLE_TOOLS,
    trimAcpToolResultOutput,
    trimEditPermissionOptions,
    trimToolResultContent,
    trimToolUseInput,
    trimToolUseResult,
} from './trimToolUseResult';
import { RpcHandlerManager } from './rpc/RpcHandlerManager';

import { registerCommonHandlers } from '../modules/common/registerCommonHandlers';
import { registerUnsupportedSideQuestionHandlers } from '../modules/common/sideQuestion';
import { appendAttachmentsToPrompt } from '../modules/common/fileUpload';
import type { ClaudeBackfillItem } from '@/claude/utils/claudeBackfill';
import { registerToolImageForCall } from '../modules/common/toolImageStore';
import { shareMarkdownImages, shareSendFileInput } from '../modules/common/sharedFileStore';
import { getCliRuntimeFeatureFlags, type CliRuntimeFeatureFlags } from './accountFeatureFlags';
import { clearCrossMachinePolicyCache, getCrossMachinePolicy } from './crossMachinePolicy';
import { normalizeInboxNoticeAnchor, PushNotificationClient } from './pushNotifications';
import {
    applyPeerReadBudget,
    computeNextPeerCallChain,
    extractReadablePeerMessage,
    formatIncomingPeerMessage,
    formatQuotedSessionData,
    isSessionPeerPrivate,
    openPeerPayload,
    readPeerDirectoryCache,
    resolveMaxPeerCallDepth,
    sealPeerPayload,
    SESSION_PEER_INFO_RPC,
    SESSION_PEER_READ_RPC,
    SESSION_PEER_SEND_RPC,
    SESSION_PEER_SPAWN_RPC,
    updatePeerDirectoryCache,
    type PeerCallChainState,
    type PeerDirectoryEntry,
    type PeerReadableMessage,
    type PeerReadResult,
    type PeerSendResult,
    type PeerSessionInfo,
} from '@/cli/sessionPeer';
import { isDebug } from '@/utils/env';
import { NON_AUTO_APPROVABLE_PERMISSION_TOOLS } from '@/utils/permissionApproval';
import { MessageArchiveWriter } from '../modules/common/messageArchive';
import {
    buildModelMode,
    CROSS_MACHINE_AUTH_TOOL_NAME,
    extractSearchableMessage,
    isSendFileToolName,
    isSessionNotificationsMuted,
    isThinkingOnly,
    ManualTriggerEnvelopeSchema,
    messageKind,
    messageLandmark,
    MODEL_MODE_DEFAULT,
    PENDING_STEER_HANDSHAKE_FLAG,
    PendingSteerRequestSchema,
    ScheduledTaskAgentSchema,
    ScheduledTaskCancelPayloadSchema,
    ScheduledTaskDispatchPayloadSchema,
    ScheduledTaskEnvelopeSchema,
    SUBSESSION_MAX_DEPTH,
    resolveModelSelectionForFlavor,
    splitFastModeSuffix,
    type MessageKind,
    type CrossMachineAuthRequestPayload,
    type CrossMachinePolicy,
    type MessageLandmark,
    type MessageSearchRole,
    type PendingSteerAck,
    type PermissionMode,
    type ScheduledTaskAgent,
    type ScheduledTaskEnvelope,
    type ScheduledTaskOfflinePolicy,
    type ScheduledTaskOverlapPolicy,
    type ScheduledTaskSessionMode,
    type ScheduleSpec,
    type SessionSubsessionMetadata,
    type SharedImage,
    type SubsessionCallbackItem,
    type SubsessionCallbackStatus,
} from 'happy-wire';
import {
    buildPendingApprovalSummary,
    formatSubsessionCallbackPrompt,
    openSubsessionSummary,
    parseSubsessionPermissionModeOption,
    readInitialModelModeEnv,
    readInitialPermissionModeEnv,
    readSubsessionEnv,
    resolveDefaultSubsessionPermissionMode,
    resolveInheritedSubsessionPermissionMode,
    resolveSubsessionPermissionModeForAgent,
    sealSubsessionSummary,
    SESSION_PEER_CONTROL_RPC,
    toInitialSubsessionMetadata,
    validatePermissionModeForAgent,
    type SubsessionPendingApprovalPayload,
} from '@/cli/subsession';
import { openOrchestratorResponse, openOrchestratorTitle, sealOrchestrator, sealTitle, type OrchestratorResumeEnvelope, type OrchestratorTaskEnvelope } from '@/orchestrator/seal';
import {
    buildScheduledEffectivePrompt,
    getScheduledTaskInitialMetadata,
    readScheduledTaskBootstrap,
    setScheduledTaskCompletionPushPolicy,
    type ScheduledTaskBootstrap,
} from '@/scheduledTasks/bootstrap';
import {
    createScheduledTaskEnvelopeOpener,
    openScheduledRunResult,
    openScheduledTask,
    sealManualTrigger,
    sealScheduledRunResult,
    sealScheduledTask,
} from '@/scheduledTasks/seal';
import type { MessageQueueItemHooks } from '@/utils/MessageQueue2';
import type { OrchestratorProvider } from '@/orchestrator/common';


function stripCapabilitiesFromMetadata(metadata: Metadata): Metadata {
    const { tools, slashCommands, slashCommandMetadata, skills, ...rest } = metadata;
    return rest;
}

/** Max messages per outbox flush — must not exceed the server's v3 messages limit (200). */
const MAX_OUTBOX_BATCH_SIZE = 200;

/** Longest an idle heartbeat waits on the outbox before going out anyway (offline, server down). */
const IDLE_DRAIN_MAX_MS = 10_000;

/** Matches App's `COMPLETION_ATTENTION_MAX_AGE_MS` (7 days). */
const COMPLETION_ATTENTION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function isSessionCompletionUnread(params: {
    active: boolean;
    lifecycleState?: string | null;
    taskCompleted?: number | null;
    completionDismissedAt?: number | null;
    now?: number;
}): boolean {
    if (!params.active || params.lifecycleState === 'archived') {
        return false;
    }
    const taskCompleted = typeof params.taskCompleted === 'number' ? params.taskCompleted : 0;
    if (!taskCompleted) {
        return false;
    }
    const now = params.now ?? Date.now();
    if (now - taskCompleted > COMPLETION_ATTENTION_MAX_AGE_MS) {
        return false;
    }
    const dismissedAt = typeof params.completionDismissedAt === 'number' ? params.completionDismissedAt : 0;
    return taskCompleted > dismissedAt;
}

function isScheduledTaskRowUnread(task: {
    lastRunStatus?: string | null;
    lastRunAt?: string | null;
    lastViewedAt?: string | null;
}): boolean {
    const status = task.lastRunStatus;
    if (!status || !task.lastRunAt) {
        return false;
    }
    if (
        status !== 'succeeded'
        && status !== 'failed'
        && status !== 'timed_out'
        && status !== 'skipped_offline'
        && status !== 'skipped_overlap'
    ) {
        return false;
    }
    const lastRunMs = Date.parse(task.lastRunAt);
    if (Number.isNaN(lastRunMs)) {
        return false;
    }
    const viewedMs = task.lastViewedAt ? Date.parse(task.lastViewedAt) : 0;
    return lastRunMs > (Number.isNaN(viewedMs) ? 0 : viewedMs);
}

function formatScheduledTaskRunRow(raw: any, key: Uint8Array): Record<string, unknown> {
    const result = raw?.sealedResult ? openScheduledRunResult(raw.sealedResult, key) : null;
    return {
        id: raw?.id ?? null,
        taskId: raw?.taskId ?? null,
        machineId: raw?.machineId ?? null,
        triggerType: raw?.triggerType ?? null,
        scheduledFor: raw?.scheduledFor ?? null,
        status: raw?.status ?? null,
        sessionId: raw?.sessionId ?? null,
        startedAt: raw?.startedAt ?? null,
        finishedAt: raw?.finishedAt ?? null,
        errorCode: raw?.errorCode ?? null,
        createdAt: raw?.createdAt ?? null,
        ...(result ? {
            outputSummary: result.outputSummary ?? null,
            errorMessage: result.errorMessage ?? null,
        } : {}),
    };
}

/** Longest an agent text waits to learn whether it is the turn's last before going out unmarked. */
const TURN_END_HOLD_MAX_MS = 1_000;

/** A reply text from the agent itself: the message a turn ends on and the app hangs its action bar from. */
function isAgentText(content: any): boolean {
    const { type, data } = content?.role === 'agent' ? content.content ?? {} : {};
    if (type === 'acp' || type === 'codex') return data?.type === 'message';
    const blocks = type === 'output' && data?.type === 'assistant' && data.isSidechain !== true ? data.message?.content : null;
    return Array.isArray(blocks) && blocks.length > 0 && blocks.every((block: any) => block.type === 'text');
}

/**
 * Any non-sidechain assistant message carrying readable text (including Claude assistant messages
 * that pair text with thinking or tool_use blocks), used for inbox notice jump anchoring.
 */
function isAgentReplyText(content: unknown): boolean {
    const record = content as { role?: unknown; content?: any } | null;
    if (!record || record.role !== 'agent') return false;
    const { type, data } = record.content ?? {};
    if (type === 'output' && data?.type === 'user') return false;
    return messageKind(record) === 'text';
}

type SessionMessageAnchor = {
    id: string;
    seq: number;
    localId?: string;
};

/** Usage and completion records sent after a turn's last text; they don't make it any less the last. */
function isTurnBookkeeping(content: any): boolean {
    const { type, data } = content?.content ?? {};
    return (type === 'acp' || type === 'codex') && (data?.type === 'token_count' || data?.type === 'task_complete');
}

/**
 * ACP (Agent Communication Protocol) message data types.
 * This is the unified format for all agent messages - CLI adapts each provider's format to ACP.
 */
export type ACPMessageData =
    // Core message types
    | { type: 'message'; message: string }
    | { type: 'reasoning'; message: string }
    | { type: 'thinking'; text: string }
    // Tool interactions
    | { type: 'tool-call'; callId: string; name: string; input: unknown; id: string }
    | { type: 'tool-result'; callId: string; output: unknown; id: string; isError?: boolean }
    // File operations
    | { type: 'file-edit'; description: string; filePath: string; diff?: string; oldContent?: string; newContent?: string; id: string }
    // Terminal/command output
    | { type: 'terminal-output'; data: string; callId: string }
    // Task lifecycle events
    | { type: 'task_started'; id: string }
    | { type: 'task_complete'; id: string }
    | { type: 'turn_aborted'; id: string }
    // Permissions
    | { type: 'permission-request'; permissionId: string; toolName: string; description: string; options?: unknown }
    // Usage/metrics
    | { type: 'token_count';[key: string]: unknown };

export type ACPProvider = 'claude' | 'codex' | 'gemini' | 'opencode' | 'antigravity' | 'deepseek' | 'qoder';


type OrchestratorSubmitTask = {
    taskKey?: string;
    title?: string;
    provider: OrchestratorProvider;
    model?: string;
    prompt: string;
    workingDirectory?: string;
    timeoutMs?: number;
    dependsOn?: string[];
    retry?: {
        maxAttempts?: number;
        backoffMs?: number;
    };
    target?: {
        type: 'current_machine' | 'machine_id';
        machineId?: string;
    };
    metadata?: Record<string, string>;
};

type OrchestratorSubmitBody = {
    title: string;
    controllerSessionId?: string;
    tasks: OrchestratorSubmitTask[];
    maxConcurrency?: number;
    mode?: 'blocking' | 'async';
    waitTimeoutMs?: number;
    pollIntervalMs?: number;
    idempotencyKey?: string;
    metadata?: Record<string, unknown>;
};

type OrchestratorListQuery = {
    status?: 'active' | 'terminal' | 'queued' | 'running' | 'canceling' | 'completed' | 'failed' | 'cancelled';
    limit?: number;
    cursor?: string;
};

type OrchestratorExecBody = {
    command: string;
    machineIds: string[] | 'all_online';
    workingDirectory?: string;
    timeoutMs?: number;
    waitMs?: number;
    maxConcurrency?: number;
    title?: string;
    controllerSessionId?: string;
};

type OrchestratorTransferBody = {
    from: { machineId: string; path: string };
    to: { machineIds: string[] | 'all_online'; path: string };
    overwrite?: boolean;
    timeoutMs?: number;
    waitMs?: number;
    title?: string;
    controllerSessionId?: string;
};

type OrchestratorSendMessageBody = {
    taskId: string;
    message: string;
    controllerSessionId?: string;
};

export class ApiSessionClient extends EventEmitter {
    private readonly token: string;
    readonly sessionId: string;
    private metadata: Metadata | null;
    private metadataVersion: number;
    private capabilities: SessionCapabilities = {};
    private capabilitiesVersion: number = 0;
    private capabilitiesSeedPromise: Promise<void> | null = null;
    private capabilitiesSeeded = false;

    get isTitlePinned(): boolean {
        if (this.metadata?.summaryPinned !== undefined) {
            return this.metadata.summaryPinned === true;
        }
        return Boolean(process.env.HAPPY_SESSION_TITLE?.trim() && process.env.HAPPY_SESSION_TITLE_PINNED === '1');
    }
    private agentState: AgentState | null;
    private agentStateVersion: number;
    private socket: Socket<ServerToClientEvents, ClientToServerEvents>;
    private pendingMessages: Array<{ message: UserMessage; hooks?: MessageQueueItemHooks }> = [];
    private pendingMessageCallback: ((message: UserMessage, hooks?: MessageQueueItemHooks) => void) | null = null;
    /** Takes a queued message into the running turn ("插话"); null while the agent cannot */
    private pendingSteerHandler: ((message: UserMessage, pendingId: string) => Promise<PendingSteerAck>) | null = null;
    /** Steer reports on their way out; the idle heartbeat goes after them */
    private steerReports = new Set<Promise<void>>();
    readonly rpcHandlerManager: RpcHandlerManager;
    private agentStateLock = new AsyncLock();
    private metadataLock = new AsyncLock();
    private capabilitiesLock = new AsyncLock();
    private syncedModel: string | null;
    private encryptionKey: Uint8Array;
    private encryptionVariant: 'legacy' | 'dataKey';
    /** Maps tool_use_id → tool name for trimming tool results before sending to App */
    private toolIdToName = new Map<string, string>();
    /** Tracks ACP tool-call IDs already sent to the message stream and whether their input was trimmed */
    private sentAcpToolCallTrimmed = new Map<string, boolean>();
    /** Outbox of encrypted messages awaiting reliable HTTP delivery via v3 API */
    private pendingOutbox: Array<{ content: string; localId: string; kind: MessageKind; landmark: MessageLandmark | null }> = [];
    /** Searchable text of outbox messages by localId, archived once the server has given them an id and seq */
    private pendingArchive = new Map<string, { role: MessageSearchRole; text: string }>();
    private messageArchive: MessageArchiveWriter;
    /** Coalescing sync that flushes the HTTP outbox */
    private sendSync: InvalidateSync;
    /** Whether the "first user message → title" seeding has already fired (idempotent guard). */
    private initialTitleSet = false;
    private allowSummaryOverwriteForNextSeed = false;
    /** Tracks an in-flight local `update-metadata` write so its `update-session` echo is not treated as a remote rename. */
    private pendingLocalMetadataUpdate: {
        expectedVersion: number;
        encodedMetadata: string;
        title: string | null;
        pinned: boolean;
    } | null = null;
    private static readonly MAX_METADATA_UPDATE_ATTEMPTS = 5;
    /** Whether the app was last told the agent is thinking. */
    private reportedThinking = false;
    /** Whether the agent is in a turn, as its launcher last said */
    private thinking = false;
    /**
     * What the agent knows of the runs whose callbacks the server has not settled yet: run id → the
     * time it knows the run as of (the endedAt of a callback handed to its queue, or the updatedAt
     * of a tool result showing the run ended). A pull meanwhile hands over only rounds ending later.
     */
    private handedCallbacks = new Map<string, string>();
    /** Pulls and acks of orchestrator callbacks, in order, so a pull comes after every ack before it */
    private callbackSync: Promise<void> = Promise.resolve();
    /** The outbox drain a pending idle heartbeat waits on; null when none is pending. */
    private idleDrain: Promise<unknown> | null = null;
    /**
     * The latest agent text, held back until we know whether the turn ends on it, with the
     * bookkeeping records sent after it.
     */
    private heldText: { content: any; trailing: unknown[]; timer: NodeJS.Timeout } | null = null;
    /**
     * The turn the agent's messages go out under, stamped on each as `meta.turn` so the app can tell
     * a turn the agent starts on its own — a background task reporting in, with no prompt to open it —
     * from the one before it. Drawn by the first message after `endTurn`, which Claude's launcher calls
     * on its SDK's `result` and `sendAgentMessage` on an ACP agent's `task_complete` or `turn_aborted`.
     */
    private turn: string | null = null;
    /**
     * Whether the turn in flight keeps its thinking off the server. Set by the user message that
     * opened the turn (or steered into it) and cleared with it, so a turn nobody asked about
     * uploads — an old app, an orchestrator callback or a local prompt never loses thinking.
     */
    private suppressThinkingUpload = false;
    /** The account's orchestrator key, which seals the tasks this session sends and opens what comes back */
    private readonly loadOrchestratorKey: () => Promise<Uint8Array>;
    /** Set when this session was spawned by the daemon for a scheduled task run (or received a reuse follow-up) */
    private scheduledTaskBootstrap: ScheduledTaskBootstrap | null = null;
    private scheduledTaskPromptDispatched = false;
    private scheduledTaskCompleted = false;
    private scheduledTaskUserIntervened = false;
    private scheduledTaskLastText = '';
    private scheduledTaskRunningPromise: Promise<void> | null = null;
    private lastScheduledTaskActivityNotifyAt = 0;
    /** Autonomous cross-session call chain state; reset to null whenever a real human sends a message. */
    private peerCallChain: PeerCallChainState | null = null;
    /** In-flight privacy toggle override so concurrent peer requests and callers see the new state immediately. */
    private peerPrivateOverride: boolean | null = null;
    /** In-flight Do Not Disturb toggle override so concurrent push/info calls see the new state immediately. */
    private notificationsMutedOverride: boolean | null = null;
    /**
     * One-shot turn-end dismissal state armed when this session marks itself read mid-turn
     * (`happy session mark-read --self`, explicit self ID, or `--all` including self).
     * Consumed as the current turn completes so the agent's own wrap-up reply does not
     * immediately re-light the unread dot or fire completion notifications.
     */
    private pendingSelfTurnDismissal: {
        suppressReadyNotification: boolean;
        suppressCompletionPush: boolean;
        dismissTaskCompleted: boolean;
    } | null = null;
    /** Tracks whether a subsession turn is in progress and has not yet reported its outcome to the parent. */
    private subsessionTurnActive = false;
    private subsessionLastText = '';
    private notifiedSubsessionApprovalRequestIds = new Set<string>();
    private subsessionReportQueue: Promise<void> = Promise.resolve();
    private lastSubsessionReportMs = 0;
    private handedSubsessionCallbacks = new Map<string, string>();
    private subsessionCallbackSync: Promise<void> = Promise.resolve();
    private lastUserContextWindow: number | null = null;
    private lastObservedPermissionMode: string | null = null;
    private lastObservedModelMode: string | null = null;
    private readonly sessionTag: string | undefined;
    private lastObservedNativeSessionId: string | undefined;
    private pendingCrossMachineApprovals = new Map<string, {
        resolve: (outcome: { approved: boolean; decision?: string; reason?: string }) => void;
    }>();
    private crossMachinePushClient: PushNotificationClient | null = null;
    private inboxNoticeTimestamps: number[] = [];
    /** Monotonic counter incremented when a new agent turn begins, bounding inbox-notice anchor upgrades to one turn. */
    private activeTurnEpoch = 0;
    /** Most recent server-assigned message anchor observed in this session (outbox or incoming user message). */
    private lastFlushedMessageAnchor: SessionMessageAnchor | null = null;
    /** Most recent agent reply text anchor flushed during the current turn. */
    private lastFlushedTurnTextAnchor: { turnEpoch: number; anchor: SessionMessageAnchor } | null = null;
    /** Outbox metadata by localId so flushOutbox knows which flushed records are agent replies for the active turn. */
    private pendingOutboxAnchorMeta = new Map<string, { isAgentReplyText: boolean; turnEpoch: number }>();
    /**
     * Most recent auto-anchored inbox notice sent during the current turn; upgraded to the turn's
     * final assistant reply once flushed at turn end.
     */
    private pendingTurnNoticeAnchor: {
        noticeId: string;
        turnEpoch: number;
        sentAfterSeq: number;
    } | null = null;
    private static readonly INBOX_NOTICE_ANCHOR_FLUSH_TIMEOUT_MS = 2_000;
    private static readonly INBOX_NOTICE_RECENT_TEXT_MAX_SEQ_GAP = 2;
    private static readonly SCHEDULED_TASK_ACTIVITY_THROTTLE_MS = 30_000;
    private static readonly SUBSESSION_LAST_TEXT_MAX_CHARS = 64_000;
    private static readonly INBOX_NOTICE_SHORT_WINDOW_MS = 5 * 60_000;
    private static readonly INBOX_NOTICE_SHORT_LIMIT = 3;
    private static readonly INBOX_NOTICE_LONG_WINDOW_MS = 60 * 60_000;
    private static readonly INBOX_NOTICE_LONG_LIMIT = 12;

    constructor(token: string, session: Session, loadOrchestratorKey: () => Promise<Uint8Array>) {
        super()
        this.token = token;
        this.loadOrchestratorKey = loadOrchestratorKey;
        this.sessionId = session.id;
        this.sessionTag = session.tag;
        this.metadata = session.metadata;
        this.metadataVersion = session.metadataVersion;
        this.agentState = session.agentState;
        this.agentStateVersion = session.agentStateVersion;
        this.syncedModel = session.metadata?.model?.trim() || null;
        this.lastObservedPermissionMode = session.metadata?.permissionMode ?? readInitialPermissionModeEnv() ?? null;
        this.lastObservedModelMode = session.metadata?.modelMode?.trim() || readInitialModelModeEnv() || null;
        this.encryptionKey = session.encryptionKey;
        this.encryptionVariant = session.encryptionVariant;
        recordSessionBinding(session.id, session.metadata);
        this.persistResumeSnapshot(session.metadata);

        const bootstrap = readScheduledTaskBootstrap();
        if (
            bootstrap
            && (
                bootstrap.revivedInPlace === true
                || !session.metadata?.scheduledTask
                || session.metadata.scheduledTask.runId === bootstrap.runId
            )
        ) {
            this.scheduledTaskBootstrap = bootstrap;
            setScheduledTaskCompletionPushPolicy(bootstrap.notifyPolicy ?? null);
        }

        // Initialize RPC handler manager
        this.rpcHandlerManager = new RpcHandlerManager({
            scopePrefix: this.sessionId,
            encryptionKey: this.encryptionKey,
            encryptionVariant: this.encryptionVariant,
            logger: (msg, data) => logger.debug(msg, data),
            onResult: (method, params, result) => {
                if (
                    method === 'permission-mode-changed'
                    && result === true
                    && typeof params?.mode === 'string'
                    && params.mode.trim()
                ) {
                    this.lastObservedPermissionMode = params.mode.trim();
                }
            },
        });
        registerCommonHandlers(this.rpcHandlerManager, this.metadata.path, this.sessionId);
        registerUnsupportedSideQuestionHandlers(this.rpcHandlerManager);
        this.rpcHandlerManager.registerHandler('scheduled-task-followup', async (params: unknown) => {
            return this.handleScheduledTaskFollowup(params);
        });
        this.rpcHandlerManager.registerHandler('scheduled-task-cancel', async (params: unknown) => {
            return this.handleScheduledTaskCancel(params);
        });
        this.rpcHandlerManager.registerHandler(SESSION_PEER_INFO_RPC, async (params: unknown) => {
            return this.handleSessionPeerInfo(params);
        });
        this.rpcHandlerManager.registerHandler(SESSION_PEER_READ_RPC, async (params: unknown) => {
            return this.handleSessionPeerRead(params);
        });
        this.rpcHandlerManager.registerHandler(SESSION_PEER_SEND_RPC, async (params: unknown) => {
            return this.handleSessionPeerSend(params);
        });
        this.rpcHandlerManager.registerHandler(SESSION_PEER_CONTROL_RPC, async (params: unknown) => {
            return this.handleSessionPeerControl(params);
        });
        this.rpcHandlerManager.registerInterceptor<{
            id?: string;
            approved?: boolean;
            decision?: string;
            reason?: string;
            mode?: string;
            allowTools?: string[];
        }, void>('permission', async (message) => {
            const requestId = typeof message?.id === 'string' ? message.id : '';
            const pending = requestId ? this.pendingCrossMachineApprovals.get(requestId) : undefined;
            if (!pending) {
                return { handled: false };
            }
            this.pendingCrossMachineApprovals.delete(requestId);
            const approved = Boolean(message.approved);
            if (approved && message.decision === 'approved_for_session') {
                // App persisted a new top allow rule into KV before replying;
                // flush cache so subsequent cross-machine calls fetch the updated policy immediately.
                clearCrossMachinePolicyCache();
            }
            this.settleCrossMachineApprovalState(requestId, {
                status: approved ? 'approved' : 'denied',
                reason: message.reason,
                mode: message.mode as PermissionMode | undefined,
                allowedTools: message.allowTools,
                decision: message.decision as 'approved' | 'approved_for_session' | 'denied' | 'abort' | undefined,
            });
            pending.resolve({
                approved,
                decision: message.decision,
                reason: message.reason,
            });
            return { handled: true, result: undefined };
        });

        // Initialize HTTP outbox sync for reliable message delivery
        this.sendSync = new InvalidateSync(() => this.flushOutbox());
        this.messageArchive = new MessageArchiveWriter(() => ({
            sessionId: this.sessionId,
            machineId: this.metadata?.machineId ?? null,
            agent: this.metadata?.flavor ?? null,
            path: this.metadata?.path ?? '',
            host: this.metadata?.host ?? '',
        }));

        //
        // Create socket
        //

        this.socket = io(configuration.serverUrl, {
            auth: {
                token: this.token,
                clientType: 'session-scoped' as const,
                sessionId: this.sessionId,
                supportsMessageReceipt: true,
                supportsCallbackLedger: true,
                [PENDING_STEER_HANDSHAKE_FLAG]: true
            },
            path: '/v1/updates',
            reconnection: true,
            reconnectionAttempts: Infinity,
            reconnectionDelay: 1000,
            reconnectionDelayMax: 5000,
            transports: ['websocket'],
            withCredentials: true,
            autoConnect: false
        });

        //
        // Handlers
        //

        this.socket.on('connect', () => {
            logger.debug('Socket connected successfully');
            this.rpcHandlerManager.onSocketConnect(this.socket);
            // A run that ended while the session was offline, or before it started (a copy's)
            this.pullOrchestratorCallbacks();
            this.pullSubsessionCallbacks();
            // An archive written while it was offline: the update that carried it is gone
            void this.pullMetadata();
        })

        // Set up global RPC request handler
        this.socket.on('rpc-request', async (data: { method: string, params: string }, callback: (response: string) => void) => {
            callback(await this.rpcHandlerManager.handleRequest(data));
        })

        this.socket.on('disconnect', (reason) => {
            logger.debug('[API] Socket disconnected:', reason);
            this.rpcHandlerManager.onSocketDisconnect();
        })

        this.socket.on('connect_error', (error) => {
            logger.debug('[API] Socket connection error:', error);
            this.rpcHandlerManager.onSocketDisconnect();
        })

        // The server's word that a run or subsession has ended: its callback is in the ledger
        this.socket.on('ephemeral', (payload: any) => {
            if (payload?.type === 'orchestrator-run-terminal') {
                this.pullOrchestratorCallbacks();
            } else if (payload?.type === 'subsession-callback') {
                this.pullSubsessionCallbacks();
            }
        });

        // A queued message to take into the running turn; it stays queued until `reportPendingSteer`
        this.socket.on('pending-steer', async (data, callback) => {
            const answer = (ack: PendingSteerAck) => typeof callback === 'function' && callback(ack);
            const request = PendingSteerRequestSchema.safeParse(data);
            if (!request.success || request.data.sid !== this.sessionId) return answer({ accepted: false, reason: 'invalid_request' });
            if (!this.pendingSteerHandler) return answer({ accepted: false, reason: 'unsupported' });
            try {
                const message = UserMessageSchema.parse(decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(request.data.content)));
                const attachments = message.meta?.attachments;
                if (attachments?.length) {
                    message.content.text = appendAttachmentsToPrompt(message.content.text, attachments);
                }
                // A steer takes the preference into the running turn from here on
                this.clearPendingSelfTurnDismissal();
                this.applyThinkingPolicy(message);
                if (this.scheduledTaskBootstrap && message.meta?.sentFrom !== 'cli') {
                    this.scheduledTaskUserIntervened = true;
                }
                if (message.meta?.sentFrom !== 'cli') {
                    this.peerCallChain = null;
                }
                answer(await this.pendingSteerHandler(message, request.data.pendingId));
            } catch (error) {
                logger.debug('[API] pending-steer failed:', error);
                answer({ accepted: false, reason: error instanceof Error ? error.message : String(error) });
            }
        });

        // Server events
        this.socket.on('update', (data: Update) => {
            const emitMessageReceipt = (params: { sid: string; messageId: string; localId: string | null; ok: boolean; error?: string }) => {
                this.socket.emit('message-receipt', {
                    sid: params.sid,
                    messageId: params.messageId,
                    localId: params.localId,
                    ok: params.ok,
                    ...(params.error ? { error: params.error } : {}),
                });
            };

            try {
                logger.debugLargeJson('[SOCKET] [UPDATE] Received update:', data);

                if (!data.body) {
                    logger.debug('[SOCKET] [UPDATE] [ERROR] No body in update!');
                    return;
                }

                if (data.body.t === 'new-message' && data.body.message.content.t === 'encrypted') {
                    const body = decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(data.body.message.content.c));

                    logger.debugLargeJson('[SOCKET] [UPDATE] Received update:', body)

                    // Try to parse as user message first
                    const userResult = UserMessageSchema.safeParse(body);
                    if (userResult.success) {
                        const typedText = userResult.data.content.text;
                        // Attached files reach the agent as paths after the text; every flavor reads them itself
                        const attachments = userResult.data.meta?.attachments;
                        if (attachments?.length) {
                            userResult.data.content.text = appendAttachmentsToPrompt(typedText, attachments);
                        }
                        // Skip echoes of our own messages — the scanner sends user
                        // messages to the server and the server broadcasts them back.
                        // Without this check the CLI would treat its own echo as an
                        // incoming app message and switch from local to remote mode.
                        if (userResult.data.meta?.sentFrom === 'cli') {
                            logger.debug('[SOCKET] [UPDATE] Ignoring echo of CLI-originated user message');
                            return;
                        }
                        if (this.scheduledTaskBootstrap) {
                            this.scheduledTaskUserIntervened = true;
                        }
                        // A real human message from the app resets the autonomous cross-session hop counter
                        this.peerCallChain = null;
                        const incomingPermissionMode = userResult.data.meta?.permissionMode;
                        if (typeof incomingPermissionMode === 'string' && incomingPermissionMode.trim()) {
                            this.lastObservedPermissionMode = incomingPermissionMode.trim();
                        }
                        if (userResult.data.meta && 'model' in userResult.data.meta) {
                            const rawModel = typeof userResult.data.meta.model === 'string'
                                ? userResult.data.meta.model.trim()
                                : '';
                            if (!rawModel || rawModel === MODEL_MODE_DEFAULT) {
                                this.lastObservedModelMode = MODEL_MODE_DEFAULT;
                            } else {
                                const baseModel = splitFastModeSuffix(rawModel).mode;
                                const effort = typeof userResult.data.meta.reasoningEffort === 'string'
                                    ? userResult.data.meta.reasoningEffort.trim() || null
                                    : null;
                                const ctxWindow = typeof userResult.data.meta.contextWindow === 'number' && userResult.data.meta.contextWindow > 0
                                    ? userResult.data.meta.contextWindow
                                    : null;
                                this.lastObservedModelMode = buildModelMode(baseModel, effort, ctxWindow);
                            }
                        }
                        // Sent from the app, so it never passed through the outbox — archive it here
                        const { id, seq, localId, createdAt } = data.body.message;
                        this.recordObservedMessageAnchor({
                            id,
                            seq,
                            ...(localId ? { localId } : {}),
                        });
                        const searchable = extractSearchableMessage(body);
                        if (searchable) {
                            this.messageArchive.append([{ type: 'message', ...searchable, id, seq, localId: localId ?? null, createdAt }]);
                        }
                        if (this.pendingMessageCallback) {
                            // Title seed for Codex/Gemini remote mode — their user messages don't re-echo through buildMessageContent
                            this.maybeSetInitialTitleFromUserText(typedText);
                            this.pendingMessageCallback(userResult.data);
                            emitMessageReceipt({
                                sid: data.body.sid,
                                messageId: data.body.message.id,
                                localId: data.body.message.localId ?? null,
                                ok: true,
                            });
                        } else {
                            this.maybeSetInitialTitleFromUserText(typedText);
                            this.pendingMessages.push({ message: userResult.data });
                            emitMessageReceipt({
                                sid: data.body.sid,
                                messageId: data.body.message.id,
                                localId: data.body.message.localId ?? null,
                                ok: true,
                            });
                        }
                    } else {
                        // If not a user message, it might be a permission response or other message type
                        this.emit('message', body);
                    }
                } else if (data.body.t === 'update-session') {
                    if (data.body.metadata) {
                        this.adoptServerMetadata(data.body.metadata.value, data.body.metadata.version);
                    }
                    if (data.body.agentState && data.body.agentState.version > this.agentStateVersion) {
                        this.agentState = data.body.agentState.value ? decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(data.body.agentState.value)) : null;
                        this.agentStateVersion = data.body.agentState.version;
                    }
                    if (data.body.capabilities && data.body.capabilities.version > this.capabilitiesVersion) {
                        this.capabilities = this.decodeCapabilitiesPayload(data.body.capabilities.value);
                        this.capabilitiesVersion = data.body.capabilities.version;
                        this.capabilitiesSeeded = true;
                    }
                } else if (data.body.t === 'update-machine') {
                    // Session clients shouldn't receive machine updates - log warning
                    logger.debug(`[SOCKET] WARNING: Session client received unexpected machine update - ignoring`);
                } else {
                    // If not a user message, it might be a permission response or other message type
                    this.emit('message', data.body);
                }
            } catch (error) {
                logger.debug('[SOCKET] [UPDATE] [ERROR] Error handling update', { error });
                if (data?.body?.t === 'new-message') {
                    const errorMessage = error instanceof Error ? error.message : String(error);
                    emitMessageReceipt({
                        sid: data.body.sid,
                        messageId: data.body.message.id,
                        localId: data.body.message.localId ?? null,
                        ok: false,
                        error: errorMessage,
                    });
                }
            }
        });

        // DEATH
        this.socket.on('error', (error) => {
            logger.debug('[API] Socket error:', error);
        });

        //
        // Connect (after short delay to give a time to add handlers)
        //

        this.socket.connect();
    }

    /**
     * Take metadata the server holds when it is newer than ours. Seeing it turn archived by someone
     * else (the app archiving a session whose process it could not reach) emits 'archived' once,
     * so the session stops as a kill would have stopped it. Our own archive (archivedBy 'cli') and
     * one already in place when the session started are not a transition and stop nothing.
     */
    private adoptServerMetadata(value: string, version: number) {
        if (version <= this.metadataVersion) return;
        const wasArchived = this.metadata?.lifecycleState === 'archived';
        const prevTitle = this.metadata?.summary?.text?.trim() || null;
        this.metadata = decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(value));
        this.metadataVersion = version;
        this.syncedModel = this.metadata?.model?.trim() || null;
        const nextTitle = this.metadata?.summary?.text?.trim() || null;
        const nextPinned = this.metadata?.summaryPinned === true;
        const pending = this.pendingLocalMetadataUpdate;
        const isLocalEcho = pending !== null
            && version === pending.expectedVersion + 1
            && (
                value === pending.encodedMetadata
                || (nextTitle === pending.title && nextPinned === pending.pinned)
            );
        if (nextTitle && nextTitle !== prevTitle && !isLocalEcho) {
            this.emit('title-changed', {
                title: nextTitle,
                pinned: nextPinned,
                source: 'remote' as const,
            });
            void this.syncOwnPeerDirectoryEntry();
        }
        if (wasArchived || this.metadata?.lifecycleState !== 'archived' || this.metadata.archivedBy === 'cli') return;
        logger.debug('[API] Session archived elsewhere, stopping');
        this.emit('archived');
    }

    private async pullMetadata() {
        try {
            const response = await axios.get(
                `${configuration.serverUrl}/v1/sessions/${encodeURIComponent(this.sessionId)}/metadata`,
                { headers: this.orchestratorHeaders(), timeout: 30_000 }
            );
            const { metadata, metadataVersion } = response.data ?? {};
            if (typeof metadata === 'string' && typeof metadataVersion === 'number') {
                this.adoptServerMetadata(metadata, metadataVersion);
            }
        } catch (error: any) {
            // A server without the endpoint (404) leaves it to the next update, as before
            if (error?.response?.status !== 404) {
                logger.debug('[API] Failed to pull session metadata', { error });
            }
        }
    }

    private orchestratorHeaders() {
        return {
            'Authorization': `Bearer ${this.token}`,
            'Content-Type': 'application/json'
        } as const;
    }

    private decodeCapabilitiesPayload(payload: string): SessionCapabilities {
        const decrypted = decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(payload));
        const parsed = SessionCapabilitiesSchema.safeParse(decrypted);
        if (!parsed.success) {
            throw new Error(`Invalid session capabilities payload: ${parsed.error.message}`);
        }
        return parsed.data;
    }

    private async ensureCapabilitiesSeeded() {
        if (this.capabilitiesSeeded) {
            return;
        }
        if (this.capabilitiesSeedPromise) {
            return this.capabilitiesSeedPromise;
        }

        this.capabilitiesSeedPromise = (async () => {
            try {
                const response = await axios.get(
                    `${configuration.serverUrl}/v1/sessions/${encodeURIComponent(this.sessionId)}/capabilities`,
                    {
                        headers: this.orchestratorHeaders(),
                        timeout: 30_000,
                    }
                );
                const capabilities = response.data?.capabilities;
                if (capabilities?.payload && typeof capabilities.version === 'number') {
                    this.capabilities = this.decodeCapabilitiesPayload(capabilities.payload);
                    this.capabilitiesVersion = capabilities.version;
                }
            } catch (error: any) {
                if (error?.response?.status !== 404) {
                    logger.debug('[API] Failed to seed session capabilities', { error });
                }
            } finally {
                this.capabilitiesSeeded = true;
                this.capabilitiesSeedPromise = null;
            }
        })();

        return this.capabilitiesSeedPromise;
    }

    getMetadataSnapshot(): Metadata | null {
        return this.metadata ? JSON.parse(JSON.stringify(this.metadata)) : null;
    }

    /**
     * Each task's title and what it is to do go sealed (see orchestrator/seal.ts), with the machine
     * it may run on and how often; the run's title carries the run's metadata.
     */
    async orchestratorSubmit(body: OrchestratorSubmitBody): Promise<any> {
        const key = await this.loadOrchestratorKey();
        const { metadata, ...rest } = body;
        const response = await axios.post(
            `${configuration.serverUrl}/v1/orchestrator/submit`,
            {
                ...rest,
                title: sealTitle(body.title, metadata, key),
                tasks: body.tasks.map(({ title, metadata, workingDirectory, ...task }) => ({
                    ...task,
                    title: sealTitle(title, metadata, key),
                    workingDirectory: workingDirectory === undefined ? undefined : sealOrchestrator(workingDirectory, key),
                    prompt: sealOrchestrator({
                        kind: 'task',
                        sealId: randomUUID(),
                        createdAt: Date.now(),
                        machineIds: [task.target?.machineId ?? this.metadata?.machineId ?? ''],
                        maxAttempts: task.retry?.maxAttempts ?? 1,
                        provider: task.provider,
                        // The server runs 'default' as the provider's own default
                        model: task.model === 'default' ? undefined : task.model,
                        prompt: task.prompt,
                        workingDirectory,
                    } satisfies OrchestratorTaskEnvelope, key),
                })),
            },
            {
                headers: this.orchestratorHeaders(),
                timeout: 60_000,
            }
        );
        return openOrchestratorResponse(response.data, key);
    }

    async orchestratorExec(body: OrchestratorExecBody): Promise<any> {
        const key = await this.loadOrchestratorKey();
        const { command, workingDirectory, title, ...rest } = body;
        const firstLine = command.trim().split('\n')[0];
        const response = await axios.post(
            `${configuration.serverUrl}/v1/orchestrator/exec`,
            {
                ...rest,
                title: sealTitle(title ?? `$ ${firstLine.length > 120 ? `${firstLine.slice(0, 120)}…` : firstLine}`, undefined, key),
                workingDirectory: workingDirectory === undefined ? undefined : sealOrchestrator(workingDirectory, key),
                prompt: sealOrchestrator({
                    kind: 'shell',
                    sealId: randomUUID(),
                    createdAt: Date.now(),
                    machineIds: body.machineIds === 'all_online' ? 'all' : body.machineIds,
                    maxAttempts: 1,
                    command,
                    workingDirectory,
                } satisfies OrchestratorTaskEnvelope, key),
            },
            {
                headers: this.orchestratorHeaders(),
                // The server holds the request open for up to waitMs
                timeout: (body.waitMs ?? 30_000) + 30_000,
            }
        );
        return openOrchestratorResponse(response.data, key);
    }

    async orchestratorTransfer(body: OrchestratorTransferBody): Promise<any> {
        const key = await this.loadOrchestratorKey();
        const { from, to, overwrite, title, ...rest } = body;
        const short = (path: string) => path.length > 60 ? `…${path.slice(-60)}` : path;
        const response = await axios.post(
            `${configuration.serverUrl}/v1/orchestrator/transfer`,
            {
                ...rest,
                title: sealTitle(title ?? `Transfer ${short(from.path)} → ${short(to.path)}`, undefined, key),
                fromMachineId: from.machineId,
                toMachineIds: to.machineIds,
                prompt: sealOrchestrator({
                    kind: 'transfer',
                    sealId: randomUUID(),
                    createdAt: Date.now(),
                    machineIds: to.machineIds === 'all_online' ? 'all' : to.machineIds,
                    maxAttempts: 1,
                    sourceMachineId: from.machineId,
                    sourcePath: from.path,
                    targetPath: to.path,
                    overwrite: overwrite ?? false,
                } satisfies OrchestratorTaskEnvelope, key),
            },
            {
                headers: this.orchestratorHeaders(),
                // The server holds the request open for up to waitMs
                timeout: (body.waitMs ?? 30_000) + 30_000,
            }
        );
        return openOrchestratorResponse(response.data, key);
    }

    async orchestratorGetContext(): Promise<any> {
        const response = await axios.get(
            `${configuration.serverUrl}/v1/orchestrator/context`,
            {
                headers: this.orchestratorHeaders(),
                timeout: 30_000,
            }
        );
        return response.data;
    }

    /** Call an RPC method another machine's daemon registered (`<machineId>:<method>`), in plaintext. */
    async callMachineRpc(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
        const response = await this.socket.timeout(timeoutMs).emitWithAck('rpc-call', { method, params });
        if (!response?.ok) {
            throw new Error(response?.error || `RPC call failed: ${method}`);
        }
        return response.result;
    }

    async orchestratorGetRun(runId: string, includeTasks: boolean = true): Promise<any> {
        const key = await this.loadOrchestratorKey();
        const response = await axios.get(
            `${configuration.serverUrl}/v1/orchestrator/runs/${encodeURIComponent(runId)}`,
            {
                headers: this.orchestratorHeaders(),
                params: { includeTasks },
                timeout: 30_000,
            }
        );
        return openOrchestratorResponse(response.data, key);
    }

    async orchestratorListRuns(query: OrchestratorListQuery = {}): Promise<any> {
        const key = await this.loadOrchestratorKey();
        const response = await axios.get(
            `${configuration.serverUrl}/v1/orchestrator/runs`,
            {
                headers: this.orchestratorHeaders(),
                params: query,
                timeout: 30_000,
            }
        );
        return openOrchestratorResponse(response.data, key);
    }

    /** A run's status and every one of its tasks, as they are now */
    async orchestratorPend(runId: string): Promise<any> {
        const key = await this.loadOrchestratorKey();
        const response = await axios.get(
            `${configuration.serverUrl}/v1/orchestrator/runs/${encodeURIComponent(runId)}/pend`,
            {
                headers: this.orchestratorHeaders(),
                params: { include: 'all_tasks', timeoutMs: 0 },
                timeout: 30_000,
            }
        );
        return openOrchestratorResponse(response.data, key);
    }

    /** The message goes sealed with the task it is for, so the server can neither read nor redirect it */
    async orchestratorSendMessage(body: OrchestratorSendMessageBody): Promise<any> {
        const key = await this.loadOrchestratorKey();
        const response = await axios.post(
            `${configuration.serverUrl}/v1/orchestrator/tasks/${encodeURIComponent(body.taskId)}/send-message`,
            {
                message: sealOrchestrator({
                    kind: 'resume',
                    sealId: randomUUID(),
                    taskId: body.taskId,
                    message: body.message,
                    createdAt: Date.now(),
                } satisfies OrchestratorResumeEnvelope, key),
                controllerSessionId: body.controllerSessionId,
            },
            {
                headers: this.orchestratorHeaders(),
                timeout: 60_000,
            }
        );
        return openOrchestratorResponse(response.data, key);
    }

    /** Cancel a run for the agent, which so knows how it ends: the server owes this session no callback for it */
    async orchestratorCancel(runId: string, body?: { reason?: string }): Promise<any> {
        const response = await axios.post(
            `${configuration.serverUrl}/v1/orchestrator/runs/${encodeURIComponent(runId)}/cancel`,
            { ...body, controllerSessionId: this.sessionId },
            {
                headers: this.orchestratorHeaders(),
                timeout: 30_000,
            }
        );
        return response.data;
    }

    /**
     * Where queued messages go to be taken into the running turn ("插话"). The handler accepts one
     * only when the agent has it now, and then reports it through `reportPendingSteer`.
     */
    /** Runs once when the session is archived by someone else: see adoptServerMetadata. */
    onArchived(handler: () => void) {
        this.once('archived', handler);
    }

    onPendingSteer(handler: (message: UserMessage, pendingId: string) => Promise<PendingSteerAck>) {
        this.pendingSteerHandler = handler;
    }

    /**
     * A steered message's fate: `read` once the agent has taken it in, which goes out after
     * everything the agent produced before it; `dropped` when the turn ended without it. Either goes
     * out before the idle heartbeat of the turn it was steered into.
     */
    reportPendingSteer(pendingId: string, outcome: 'read' | 'dropped') {
        if (outcome === 'read') this.releaseHeldText(false);
        const report = (outcome === 'read' ? this.sendSync.invalidateAndAwait().catch(() => {}) : Promise.resolve())
            .then(() => {
                this.socket.emit('pending-steer-result', { sid: this.sessionId, pendingId, outcome });
            })
            .finally(() => this.steerReports.delete(report));
        this.steerReports.add(report);
    }

    /**
     * Where the session's user messages go: the app's, and the orchestrator callbacks the agent is
     * owed, whose `hooks` the agent's queue calls when it hands the message over or drops it.
     */
    onUserMessage(callback: (data: UserMessage, hooks?: MessageQueueItemHooks) => void) {
        // Every message handed to the agent passes through here, so the turn's upload preference
        // follows the message that opened it no matter how long it waited in the queue.
        this.pendingMessageCallback = (message, hooks) => {
            this.clearPendingSelfTurnDismissal();
            this.notifyScheduledTaskActivity();
            this.applyThinkingPolicy(message);
            if (message.meta && 'contextWindow' in message.meta) {
                this.lastUserContextWindow = typeof message.meta.contextWindow === 'number' && message.meta.contextWindow > 0
                    ? message.meta.contextWindow
                    : null;
            }
            callback(message, hooks);
        };
        while (this.pendingMessages.length > 0) {
            const { message, hooks } = this.pendingMessages.shift()!;
            this.pendingMessageCallback(message, hooks);
        }
        if (this.scheduledTaskBootstrap && !this.scheduledTaskPromptDispatched) {
            this.dispatchScheduledTaskPrompt();
        }
    }

    /**
     * Injects the scheduled task's initial prompt into the session as a user message:
     * persists it encrypted to the server (echo ignored via `sentFrom: 'cli'`) and hands
     * it directly to the active agent callback.
     */
    private dispatchScheduledTaskPrompt() {
        const bootstrap = this.scheduledTaskBootstrap;
        if (!bootstrap || !this.pendingMessageCallback || this.scheduledTaskPromptDispatched || this.scheduledTaskCompleted) {
            return;
        }
        this.scheduledTaskPromptDispatched = true;
        if (bootstrap.permissionMode?.trim()) {
            this.lastObservedPermissionMode = bootstrap.permissionMode.trim();
        }
        if (bootstrap.modelMode?.trim()) {
            this.lastObservedModelMode = bootstrap.modelMode.trim();
        }
        if (bootstrap.contextResetNotice?.trim()) {
            this.sendSessionEvent({
                type: 'message',
                message: bootstrap.contextResetNotice.trim(),
            });
        }
        const modelSelection = bootstrap.modelMode
            ? resolveModelSelectionForFlavor(this.metadata?.flavor, bootstrap.modelMode)
            : null;
        const userMessage: UserMessage = {
            role: 'user',
            content: {
                type: 'text',
                text: bootstrap.prompt,
            },
            meta: {
                sentFrom: 'cli',
                ...(bootstrap.permissionMode ? { permissionMode: bootstrap.permissionMode as any } : {}),
                ...(modelSelection ? {
                    model: modelSelection.model,
                    reasoningEffort: modelSelection.reasoningEffort,
                    ...(modelSelection.contextWindow !== undefined ? { contextWindow: modelSelection.contextWindow } : {}),
                } : {}),
            },
        };
        this.maybeSetInitialTitleFromUserText(bootstrap.title || bootstrap.prompt);
        this.enqueueMessage(userMessage);
        this.pendingMessageCallback(userMessage);
    }

    private recordScheduledTaskAgentText(text: unknown) {
        if (typeof text !== 'string') return;
        const trimmed = text.trim();
        if (!trimmed) return;
        if (this.scheduledTaskBootstrap && !this.scheduledTaskCompleted) {
            this.scheduledTaskLastText = trimmed.length > 2000 ? trimmed.slice(0, 2000) : trimmed;
        }
        if (this.getSubsessionMetadata() && this.subsessionTurnActive) {
            this.subsessionLastText = trimmed.length > ApiSessionClient.SUBSESSION_LAST_TEXT_MAX_CHARS
                ? trimmed.slice(0, ApiSessionClient.SUBSESSION_LAST_TEXT_MAX_CHARS)
                : trimmed;
        }
    }

    /**
     * Notifies the local daemon (throttled) whenever a new message flows through this
     * scheduled task session so the daemon's inactivity watchdog resets on active progress.
     */
    private notifyScheduledTaskActivity() {
        const bootstrap = this.scheduledTaskBootstrap;
        if (!bootstrap || !this.scheduledTaskPromptDispatched || this.scheduledTaskCompleted) {
            return;
        }
        const now = Date.now();
        if (now - this.lastScheduledTaskActivityNotifyAt < ApiSessionClient.SCHEDULED_TASK_ACTIVITY_THROTTLE_MS) {
            return;
        }
        this.lastScheduledTaskActivityNotifyAt = now;
        void notifyDaemonScheduledRunActivity(bootstrap.runId, bootstrap.dispatchToken).catch((error) => {
            logger.debug(`[SCHEDULED TASK] Failed to notify daemon of activity for run ${bootstrap.runId}:`, error);
        });
    }

    /**
     * Handles a `scheduled-task-followup` RPC from the server when a `sessionMode === 'reuse'`
     * scheduled task fires while this session process is still online.
     * Re-verifies the sealed envelope with the account orchestrator key before injecting the turn.
     *
     * A session that is online but busy (still starting, mid-turn, or on an unfinished run) answers
     * `accepted: false, reason: 'busy'` so the server skips this run instead of spawning a second
     * process on the same agent conversation (or requeues it). Accepting the run rewrites `metadata.scheduledTask`
     * so the app shows this run's permission/model mode, and points the completion-push policy
     * at this run's `notifyPolicy`.
     */
    private async handleScheduledTaskFollowup(rawParams: unknown): Promise<{ accepted: boolean; sessionId: string; reason?: 'busy' }> {
        const parsed = ScheduledTaskDispatchPayloadSchema.safeParse(rawParams);
        if (!parsed.success) {
            throw new Error(`Invalid scheduled-task-followup payload: ${parsed.error.message}`);
        }
        const payload = parsed.data;
        const machineId = this.metadata?.machineId;
        if (!machineId) {
            throw new Error('Session has no machineId metadata; cannot verify scheduled task seal');
        }
        const runningScheduledRun = this.scheduledTaskBootstrap && !this.scheduledTaskCompleted;
        if (!this.pendingMessageCallback || this.thinking || runningScheduledRun) {
            return { accepted: false, sessionId: this.sessionId, reason: 'busy' };
        }

        const opener = createScheduledTaskEnvelopeOpener({
            loadKey: () => this.loadOrchestratorKey(),
            machineId,
        });
        const envelope = await opener.open(payload);
        if (envelope.taskType !== 'agent') {
            throw new Error(`Unsupported taskType for session follow-up: ${envelope.taskType}`);
        }

        const effectivePrompt = buildScheduledEffectivePrompt(envelope);
        this.scheduledTaskBootstrap = {
            taskId: envelope.taskId,
            runId: payload.runId,
            dispatchToken: payload.dispatchToken,
            prompt: effectivePrompt,
            title: envelope.title || undefined,
            permissionMode: envelope.permissionMode,
            modelMode: envelope.modelMode,
            sessionMode: envelope.sessionMode,
            notifyPolicy: payload.notifyPolicy,
            externalContext: envelope.externalContext,
            sessionIcon: envelope.externalContext?.source === 'dootask' ? 'dootask' : undefined,
        };
        this.scheduledTaskPromptDispatched = false;
        this.scheduledTaskCompleted = false;
        this.scheduledTaskUserIntervened = false;
        this.scheduledTaskLastText = '';
        this.lastScheduledTaskActivityNotifyAt = 0;
        setScheduledTaskCompletionPushPolicy(payload.notifyPolicy ?? null);
        const { scheduledTask } = getScheduledTaskInitialMetadata(this.scheduledTaskBootstrap);
        this.updateMetadata((current) => ({ ...current, scheduledTask }));

        // Report `running` immediately (serialized ahead of completion reporting)
        this.scheduledTaskRunningPromise = reportWithRetry(`running of scheduled run ${payload.runId}`, () => axios.post(
            `${configuration.serverUrl}/v1/scheduled-tasks/runs/${encodeURIComponent(payload.runId)}/report`,
            {
                dispatchToken: payload.dispatchToken,
                status: 'running',
                sessionId: this.sessionId,
            },
            {
                headers: {
                    Authorization: `Bearer ${this.token}`,
                    'Content-Type': 'application/json',
                },
                timeout: 30_000,
            },
        ).then(() => undefined), Date.now() + 60_000);

        this.dispatchScheduledTaskPrompt();
        return { accepted: true, sessionId: this.sessionId };
    }

    /**
     * Handles a `scheduled-task-cancel` RPC from the server when it cancels or times out the run this
     * session is executing. The daemon only tracks runs it spawned, so a follow-up run in a reuse
     * session is stopped here: the run is closed locally without a `succeeded` report (the server
     * already settled it) and a turn still in progress is aborted, so the session stops answering
     * busy to the task's next runs. The session itself stays up for the next run.
     */
    private async handleScheduledTaskCancel(rawParams: unknown): Promise<{ accepted: boolean; notFound?: boolean }> {
        const parsed = ScheduledTaskCancelPayloadSchema.safeParse(rawParams);
        if (!parsed.success) {
            throw new Error(`Invalid scheduled-task-cancel payload: ${parsed.error.message}`);
        }
        const bootstrap = this.scheduledTaskBootstrap;
        if (!bootstrap || bootstrap.runId !== parsed.data.runId) {
            return { accepted: true, notFound: true };
        }
        if (bootstrap.dispatchToken !== parsed.data.dispatchToken) {
            throw new Error(`Invalid dispatchToken for scheduled run ${parsed.data.runId}`);
        }
        if (this.scheduledTaskCompleted) {
            return { accepted: true };
        }
        this.scheduledTaskCompleted = true;
        if (this.thinking) {
            await this.rpcHandlerManager.invokeLocal('abort');
        }
        return { accepted: true };
    }

    private reportScheduledTaskCompleted() {
        const bootstrap = this.scheduledTaskBootstrap;
        if (!bootstrap || !this.scheduledTaskPromptDispatched || this.scheduledTaskCompleted) {
            return;
        }
        this.scheduledTaskCompleted = true;
        // Clear the daemon's local timeout watchdog immediately so the completed session is not killed at timeoutSec
        void notifyDaemonScheduledRunSettled(bootstrap.runId, bootstrap.dispatchToken).catch((error) => {
            logger.debug(`[SCHEDULED TASK] Failed to notify daemon of settled run ${bootstrap.runId}:`, error);
        });
        const rawSummary = this.scheduledTaskLastText || null;
        const resetNotice = bootstrap.contextResetNotice?.trim();
        const combinedSummary = resetNotice
            ? (rawSummary ? `[${resetNotice}]\n${rawSummary}` : `[${resetNotice}]`)
            : rawSummary;
        const outputSummary = combinedSummary && combinedSummary.length > 2000
            ? combinedSummary.slice(0, 2000)
            : combinedSummary;
        const runningPromise = this.scheduledTaskRunningPromise;
        this.scheduledTaskRunningPromise = null;
        void (async () => {
            try {
                if (runningPromise) {
                    await runningPromise;
                }
                const key = await this.loadOrchestratorKey();
                const sealedResult = sealScheduledRunResult({
                    kind: 'scheduled-run-result',
                    taskId: bootstrap.taskId,
                    runId: bootstrap.runId,
                    outputSummary,
                }, key);
                // Retried so a network blip does not leave a finished run to be timed out by the server
                await reportWithRetry(`completion of scheduled run ${bootstrap.runId}`, () => axios.post(
                    `${configuration.serverUrl}/v1/scheduled-tasks/runs/${encodeURIComponent(bootstrap.runId)}/report`,
                    {
                        dispatchToken: bootstrap.dispatchToken,
                        status: 'succeeded',
                        sessionId: this.sessionId,
                        sealedResult,
                    },
                    {
                        headers: {
                            Authorization: `Bearer ${this.token}`,
                            'Content-Type': 'application/json',
                        },
                        timeout: 30_000,
                    },
                ).then(() => undefined), Date.now() + 5 * 60_000);

                // For `new_archive` scheduled runs, auto-archive & stop the ephemeral session once
                // completion has been reported cleanly — unless the user took over.
                if (
                    bootstrap.sessionMode === 'new_archive'
                    && !this.scheduledTaskUserIntervened
                    && !this.thinking
                ) {
                    logger.debug(`[SCHEDULED TASK] Auto-archiving completed new_archive session ${this.sessionId} for run ${bootstrap.runId}`);
                    const killed = await this.rpcHandlerManager.invokeLocal('killSession');
                    if (!killed) {
                        await stopDaemonSession(this.sessionId).catch(() => {});
                    }
                }
            } catch (error) {
                logger.debug(`[SCHEDULED TASK] Failed to report completion for run ${bootstrap.runId}:`, error);
            }
        })();
    }

    /**
     * Resolves default agent & qoderBuild from the current session's metadata flavor.
     */
    private resolveDefaultScheduledAgent(): { agent: ScheduledTaskAgent; qoderBuild?: 'intl' | 'cn' } {
        const flavor = this.metadata?.flavor;
        if (flavor === 'qodercn') {
            return { agent: 'qoder', qoderBuild: 'cn' };
        }
        const parsed = ScheduledTaskAgentSchema.safeParse(flavor);
        if (parsed.success) {
            if (parsed.data === 'qoder') {
                return { agent: 'qoder', qoderBuild: this.metadata?.qoderBuild ?? 'intl' };
            }
            return { agent: parsed.data };
        }
        return { agent: 'claude' };
    }

    /**
     * Resolves the current session's active model + reasoning effort (+ context window) as a
     * ModelMode when the scheduled task targets the same agent as this session.
     */
    private resolveDefaultScheduledModelMode(agent: ScheduledTaskAgent, qoderBuild?: 'intl' | 'cn'): string | undefined {
        const defaults = this.resolveDefaultScheduledAgent();
        if (agent !== defaults.agent) {
            return undefined;
        }
        if (agent === 'qoder' && qoderBuild && defaults.qoderBuild && qoderBuild !== defaults.qoderBuild) {
            return undefined;
        }
        return this.extractCurrentModelMode(this.metadata) ?? undefined;
    }

    async scheduledTaskCreate(input: {
        title: string;
        prompt: string;
        scheduleSpec: ScheduleSpec;
        timezone?: string;
        machineId?: string;
        directory?: string;
        agent?: ScheduledTaskAgent;
        qoderBuild?: 'intl' | 'cn';
        modelMode?: string;
        permissionMode?: string;
        sessionMode?: ScheduledTaskSessionMode;
        reuseCurrentSession?: boolean;
        useWorktree?: boolean;
        offlinePolicy?: ScheduledTaskOfflinePolicy;
        overlapPolicy?: ScheduledTaskOverlapPolicy;
        timeoutSec?: number;
        enabled?: boolean;
    }): Promise<Record<string, unknown>> {
        const machineId = input.machineId?.trim() || this.metadata?.machineId;
        if (!machineId) {
            const err = new Error('Cannot determine target machineId; please provide --machine explicitly.') as Error & { code?: string };
            err.code = 'invalid_arguments';
            throw err;
        }
        const isSameMachine = !this.metadata?.machineId || machineId === this.metadata.machineId;
        if (!isSameMachine && input.reuseCurrentSession) {
            const err = new Error('Cannot use --reuse-current-session when targeting another machine.') as Error & { code?: string };
            err.code = 'invalid_arguments';
            throw err;
        }
        const explicitDirectory = input.directory?.trim();
        const directory = explicitDirectory || (isSameMachine ? this.metadata?.path : undefined);
        if (!directory) {
            const message = isSameMachine
                ? 'Cannot determine working directory; please provide --directory explicitly.'
                : 'Pass --directory <dir> explicitly when creating a scheduled task on another machine.';
            const err = new Error(message) as Error & { code?: string };
            err.code = 'invalid_arguments';
            throw err;
        }

        const defaults = this.resolveDefaultScheduledAgent();
        const agent = input.agent ?? defaults.agent;
        const qoderBuild = input.qoderBuild ?? (agent === 'qoder' ? defaults.qoderBuild : undefined);
        const explicitModelMode = input.modelMode?.trim();
        const modelMode = explicitModelMode !== undefined && explicitModelMode !== ''
            ? explicitModelMode
            : this.resolveDefaultScheduledModelMode(agent, qoderBuild);
        const permissionMode = input.permissionMode ?? (agent === 'claude' ? 'bypassPermissions' : agent === 'codex' ? 'full-auto' : 'yolo');
        const timezone = input.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
        const sessionMode: ScheduledTaskSessionMode = input.reuseCurrentSession
            ? 'reuse'
            : (input.sessionMode ?? 'new');
        const reuseSessionId = input.reuseCurrentSession ? this.sessionId : null;
        const offlinePolicy: ScheduledTaskOfflinePolicy = input.offlinePolicy ?? 'catch_up';
        const overlapPolicy: ScheduledTaskOverlapPolicy = input.overlapPolicy ?? 'skip';
        const timeoutSec = input.timeoutSec ?? 3600;
        const useWorktree = input.useWorktree ?? false;
        const taskId = randomUUID();

        const envelope: ScheduledTaskEnvelope = ScheduledTaskEnvelopeSchema.parse({
            kind: 'scheduled-task',
            version: 1,
            taskId,
            machineId,
            schedule: input.scheduleSpec,
            timezone,
            offlinePolicy,
            offlineGraceSec: 3600,
            title: input.title,
            taskType: 'agent',
            prompt: input.prompt,
            directory,
            useWorktree,
            agent,
            ...(qoderBuild ? { qoderBuild } : {}),
            ...(modelMode ? { modelMode } : {}),
            permissionMode,
            sessionMode,
            timeoutSec,
        });

        const key = await this.loadOrchestratorKey();
        const sealedPayload = sealScheduledTask(envelope, key);

        const response = await axios.post(
            `${configuration.serverUrl}/v1/scheduled-tasks`,
            {
                id: taskId,
                machineId,
                enabled: input.enabled ?? true,
                scheduleSpec: input.scheduleSpec,
                timezone,
                overlapPolicy,
                offlinePolicy,
                offlineGraceSec: 3600,
                timeoutSec,
                notifyPolicy: 'on_error',
                sessionMode,
                reuseSessionId,
                sealedPayload,
                payloadVersion: 1,
            },
            {
                headers: this.orchestratorHeaders(),
                timeout: 30_000,
            },
        );
        const raw = response.data?.task ?? {};
        return {
            id: raw.id ?? taskId,
            title: envelope.title,
            enabled: raw.enabled,
            scheduleSpec: raw.scheduleSpec ?? input.scheduleSpec,
            timezone: raw.timezone ?? timezone,
            nextRunAt: raw.nextRunAt ?? null,
            machineId: raw.machineId ?? machineId,
            directory: envelope.directory,
            agent: envelope.agent,
            modelMode: envelope.modelMode ?? null,
            permissionMode: envelope.permissionMode,
            sessionMode: raw.sessionMode ?? sessionMode,
            reuseSessionId: raw.reuseSessionId ?? reuseSessionId,
            useWorktree: envelope.useWorktree,
        };
    }

    async scheduledTaskList(opts?: {
        machineId?: string;
        includeDisabled?: boolean;
        unreadOnly?: boolean;
    }): Promise<Array<Record<string, unknown>>> {
        const key = await this.loadOrchestratorKey();
        const params: Record<string, string> = {};
        if (opts?.machineId) {
            params.machineId = opts.machineId;
        }
        const response = await axios.get(
            `${configuration.serverUrl}/v1/scheduled-tasks`,
            {
                params,
                headers: this.orchestratorHeaders(),
                timeout: 30_000,
            },
        );
        const rawTasks: any[] = Array.isArray(response.data?.tasks) ? response.data.tasks : [];
        const includeDisabled = opts?.includeDisabled ?? true;
        return rawTasks
            .filter((t) => includeDisabled || t.enabled)
            .map((t) => {
                const env = openScheduledTask(t.sealedPayload, key);
                const lastViewedAt: string | null = t.lastViewedAt ?? null;
                const unread = isScheduledTaskRowUnread({
                    lastRunStatus: t.lastRunStatus,
                    lastRunAt: t.lastRunAt,
                    lastViewedAt,
                });
                return {
                    id: t.id,
                    title: env?.title ?? '(unable to decrypt)',
                    prompt: env?.prompt ?? null,
                    enabled: t.enabled,
                    scheduleSpec: t.scheduleSpec,
                    timezone: t.timezone,
                    nextRunAt: t.nextRunAt,
                    lastRunAt: t.lastRunAt,
                    lastRunStatus: t.lastRunStatus,
                    lastViewedAt,
                    unread,
                    machineId: t.machineId,
                    directory: env?.directory ?? null,
                    agent: env?.agent ?? null,
                    modelMode: env?.modelMode ?? null,
                    permissionMode: env?.permissionMode ?? null,
                    sessionMode: t.sessionMode,
                    reuseSessionId: t.reuseSessionId,
                    useWorktree: env?.useWorktree ?? false,
                };
            })
            .filter((t) => !opts?.unreadOnly || t.unread === true);
    }

    async scheduledTaskSummary(): Promise<Record<string, unknown>> {
        const response = await axios.get(
            `${configuration.serverUrl}/v1/scheduled-tasks/summary`,
            {
                headers: this.orchestratorHeaders(),
                timeout: 30_000,
            },
        );
        return (response.data && typeof response.data === 'object') ? response.data : {};
    }

    async scheduledTaskMarkRead(opts: {
        taskId?: string;
        taskIds?: string[];
        all?: boolean;
    }): Promise<Record<string, unknown>> {
        if (opts.all) {
            const response = await axios.post(
                `${configuration.serverUrl}/v1/scheduled-tasks/viewed-all`,
                {},
                {
                    headers: this.orchestratorHeaders(),
                    timeout: 30_000,
                },
            );
            const updated: Array<{ taskId: string; lastViewedAt: string }> = Array.isArray(response.data?.updated)
                ? response.data.updated
                : [];
            return {
                all: true,
                updatedCount: updated.length,
                updated,
            };
        }

        const ids = [...new Set([
            ...(opts.taskId ? [opts.taskId] : []),
            ...(opts.taskIds ?? []),
        ])];
        if (ids.length === 0) {
            const err = new Error('Pass taskId, taskIds, or all: true.');
            (err as any).code = 'invalid_arguments';
            throw err;
        }
        if (ids.length === 1) {
            const response = await axios.post(
                `${configuration.serverUrl}/v1/scheduled-tasks/${encodeURIComponent(ids[0])}/viewed`,
                {},
                {
                    headers: this.orchestratorHeaders(),
                    timeout: 30_000,
                },
            );
            return {
                taskId: response.data?.taskId ?? ids[0],
                lastViewedAt: response.data?.lastViewedAt ?? null,
            };
        }

        const response = await axios.post(
            `${configuration.serverUrl}/v1/scheduled-tasks/viewed-all`,
            { taskIds: ids },
            {
                headers: this.orchestratorHeaders(),
                timeout: 30_000,
            },
        );
        const updated: Array<{ taskId: string; lastViewedAt: string }> = Array.isArray(response.data?.updated)
            ? response.data.updated
            : [];
        return {
            taskIds: ids,
            updatedCount: updated.length,
            updated,
        };
    }

    async scheduledTaskRuns(opts: {
        taskId: string;
        limit?: number;
        beforeId?: string;
    }): Promise<{
        taskId: string;
        runs: Array<Record<string, unknown>>;
        hasMore: boolean;
        nextCursor: string | null;
    }> {
        const key = await this.loadOrchestratorKey();
        const params: Record<string, string | number> = {};
        if (typeof opts.limit === 'number') {
            params.limit = opts.limit;
        }
        if (opts.beforeId) {
            params.beforeId = opts.beforeId;
        }
        const response = await axios.get(
            `${configuration.serverUrl}/v1/scheduled-tasks/${encodeURIComponent(opts.taskId)}/runs`,
            {
                params,
                headers: this.orchestratorHeaders(),
                timeout: 30_000,
            },
        );
        const rawRuns: any[] = Array.isArray(response.data?.runs) ? response.data.runs : [];
        return {
            taskId: opts.taskId,
            runs: rawRuns.map((run) => formatScheduledTaskRunRow(run, key)),
            hasMore: Boolean(response.data?.hasMore),
            nextCursor: typeof response.data?.nextCursor === 'string' ? response.data.nextCursor : null,
        };
    }

    async scheduledTaskTrigger(taskId: string): Promise<{
        taskId: string;
        machineId: string;
        title: string | null;
        run: Record<string, unknown>;
    }> {
        const key = await this.loadOrchestratorKey();
        const taskRes = await axios.get(
            `${configuration.serverUrl}/v1/scheduled-tasks/${encodeURIComponent(taskId)}`,
            {
                params: { runsLimit: 1 },
                headers: this.orchestratorHeaders(),
                timeout: 30_000,
            },
        );
        const task = taskRes.data?.task;
        if (!task || typeof task.machineId !== 'string' || !task.machineId) {
            const err = new Error(`Scheduled task not found: ${taskId}`);
            (err as any).code = 'scheduled_task_not_found';
            throw err;
        }
        const env = openScheduledTask(task.sealedPayload, key);
        const manualEnvelope = ManualTriggerEnvelopeSchema.parse({
            kind: 'scheduled-task-manual',
            sealId: randomUUID(),
            taskId,
            machineId: task.machineId,
            createdAt: Date.now(),
        });
        const manualTriggerSeal = sealManualTrigger(manualEnvelope, key);
        const triggerRes = await axios.post(
            `${configuration.serverUrl}/v1/scheduled-tasks/${encodeURIComponent(taskId)}/trigger`,
            { manualTriggerSeal },
            {
                headers: this.orchestratorHeaders(),
                timeout: 30_000,
            },
        );
        return {
            taskId,
            machineId: task.machineId,
            title: env?.title ?? null,
            run: formatScheduledTaskRunRow(triggerRes.data?.run, key),
        };
    }

    async scheduledTaskCancelRun(runId: string): Promise<{
        runId: string;
        run: Record<string, unknown>;
    }> {
        const key = await this.loadOrchestratorKey();
        const response = await axios.post(
            `${configuration.serverUrl}/v1/scheduled-tasks/runs/${encodeURIComponent(runId)}/cancel`,
            {},
            {
                headers: this.orchestratorHeaders(),
                timeout: 30_000,
            },
        );
        return {
            runId,
            run: formatScheduledTaskRunRow(response.data?.run, key),
        };
    }

    async scheduledTaskUpdate(input: {
        taskId: string;
        enabled?: boolean;
        title?: string;
        prompt?: string;
        scheduleSpec?: ScheduleSpec;
        timezone?: string;
        modelMode?: string;
        permissionMode?: string;
        sessionMode?: ScheduledTaskSessionMode;
        useWorktree?: boolean;
        offlinePolicy?: ScheduledTaskOfflinePolicy;
        overlapPolicy?: ScheduledTaskOverlapPolicy;
        timeoutSec?: number;
    }): Promise<Record<string, unknown>> {
        const key = await this.loadOrchestratorKey();
        const existingRes = await axios.get(
            `${configuration.serverUrl}/v1/scheduled-tasks/${encodeURIComponent(input.taskId)}`,
            {
                params: { runsLimit: 1 },
                headers: this.orchestratorHeaders(),
                timeout: 30_000,
            },
        );
        const existing = existingRes.data?.task;
        if (!existing) {
            throw new Error(`Scheduled task not found: ${input.taskId}`);
        }
        const currentEnv = openScheduledTask(existing.sealedPayload, key);
        if (!currentEnv) {
            throw new Error('Unable to decrypt existing scheduled task payload');
        }

        const nextSchedule = input.scheduleSpec ?? currentEnv.schedule;
        const nextTimezone = input.timezone ?? existing.timezone ?? currentEnv.timezone;
        const nextSessionMode = input.sessionMode ?? currentEnv.sessionMode;
        const nextOfflinePolicy = input.offlinePolicy ?? currentEnv.offlinePolicy;
        const nextTimeoutSec = input.timeoutSec ?? currentEnv.timeoutSec;
        const nextVersion = (typeof existing.payloadVersion === 'number' ? existing.payloadVersion : currentEnv.version) + 1;
        const nextModelMode = input.modelMode !== undefined
            ? (input.modelMode.trim() || MODEL_MODE_DEFAULT)
            : currentEnv.modelMode;
        const nextPermissionMode = input.permissionMode !== undefined
            ? input.permissionMode
            : currentEnv.permissionMode;

        const nextEnv: ScheduledTaskEnvelope = ScheduledTaskEnvelopeSchema.parse({
            ...currentEnv,
            version: nextVersion,
            schedule: nextSchedule,
            timezone: nextTimezone,
            offlinePolicy: nextOfflinePolicy,
            title: input.title ?? currentEnv.title,
            prompt: input.prompt ?? currentEnv.prompt,
            ...(nextModelMode ? { modelMode: nextModelMode } : {}),
            permissionMode: nextPermissionMode,
            useWorktree: input.useWorktree ?? currentEnv.useWorktree,
            sessionMode: nextSessionMode,
            timeoutSec: nextTimeoutSec,
        });

        const sealedPayload = sealScheduledTask(nextEnv, key);
        const patchBody: Record<string, unknown> = {
            scheduleSpec: nextSchedule,
            timezone: nextTimezone,
            offlinePolicy: nextOfflinePolicy,
            timeoutSec: nextTimeoutSec,
            sessionMode: nextSessionMode,
            sealedPayload,
            payloadVersion: nextVersion,
            ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
            ...(input.overlapPolicy !== undefined ? { overlapPolicy: input.overlapPolicy } : {}),
        };

        const patchRes = await axios.patch(
            `${configuration.serverUrl}/v1/scheduled-tasks/${encodeURIComponent(input.taskId)}`,
            patchBody,
            {
                headers: this.orchestratorHeaders(),
                timeout: 30_000,
            },
        );
        const updated = patchRes.data?.task ?? {};
        return {
            id: updated.id ?? input.taskId,
            title: nextEnv.title,
            enabled: updated.enabled,
            scheduleSpec: updated.scheduleSpec ?? nextSchedule,
            timezone: updated.timezone ?? nextTimezone,
            nextRunAt: updated.nextRunAt ?? null,
            modelMode: nextEnv.modelMode ?? null,
            permissionMode: nextEnv.permissionMode,
            sessionMode: updated.sessionMode ?? nextSessionMode,
            useWorktree: nextEnv.useWorktree,
        };
    }

    async scheduledTaskDelete(taskId: string): Promise<{ deleted: boolean; taskId: string }> {
        await axios.delete(
            `${configuration.serverUrl}/v1/scheduled-tasks/${encodeURIComponent(taskId)}`,
            {
                headers: this.orchestratorHeaders(),
                timeout: 30_000,
            },
        );
        return { deleted: true, taskId };
    }

    /** A message that states the preference sets it for its turn; one that stays silent (an old
     *  app, an orchestrator callback) leaves the turn as it is. */
    private applyThinkingPolicy(message: UserMessage) {
        const suppress = message.meta?.suppressThinking;
        if (typeof suppress === 'boolean') this.suppressThinkingUpload = suppress;
    }

    /**
     * Hand the agent the orchestrator callbacks it is owed (the server's ledger keeps each until it
     * is acked), while it is between turns: on connecting, when its turn ends, and when the server
     * says a run has ended. One owed while the agent is busy waits for its turn to end. Each is
     * acked once the agent's queue hands it over; one the queue drops (an abort) is pulled again.
     */
    private pullOrchestratorCallbacks() {
        this.callbackSync = this.callbackSync.then(async () => {
            const response = await axios.post(
                `${configuration.serverUrl}/v1/orchestrator/sessions/${encodeURIComponent(this.sessionId)}/callbacks`,
                // The session this one was copied or resumed from, whose callbacks it takes while that one is offline
                { predecessorSessionId: process.env.HAPPY_FORKED_FROM_SESSION_ID?.trim() || undefined },
                { headers: this.orchestratorHeaders(), timeout: 30_000 },
            );
            const callbacks: Array<{ runId: string; title: string; status: string; endedAt: string }> = response.data.data.callbacks;
            const due = callbacks.filter((callback) => !this.thinking
                && !(Date.parse(callback.endedAt) <= Date.parse(this.handedCallbacks.get(callback.runId) ?? '')));
            const key = await this.loadOrchestratorKey();
            for (const callback of due) {
                const title = openOrchestratorTitle(callback.title, key);
                const text = [
                    '<orchestrator-callback>',
                    `Run "${title}" (${callback.runId}) reached terminal state: ${callback.status}.`,
                    `Run \`happy run read ${callback.runId}\` (or \`happy run list\`) to fetch its results.`,
                    '</orchestrator-callback>',
                ].join('\n');
                const message = { role: 'user' as const, content: { type: 'text' as const, text }, meta: {} };
                const hooks: MessageQueueItemHooks = {
                    taken: () => void this.orchestratorCallbacksAck([{ runId: callback.runId, knownAt: callback.endedAt }]),
                    dropped: () => {
                        this.handedCallbacks.delete(callback.runId);
                        this.pullOrchestratorCallbacks();
                    },
                };
                this.handedCallbacks.set(callback.runId, callback.endedAt);
                logger.debug(`[API] Handing the agent the callback of run ${callback.runId}`);
                if (this.pendingMessageCallback) {
                    this.pendingMessageCallback(message, hooks);
                } else {
                    this.pendingMessages.push({ message, hooks });
                }
            }
        }).catch((error) => logger.debug('[API] Pulling orchestrator callbacks failed:', error));
    }

    /**
     * Tell the server the agent knows these runs as of `knownAt` — the end of a callback it was
     * handed, or a tool result that showed the run ended — settling the callbacks of rounds that
     * ended by then. It counts at once here, so a pull already under way does not hand them over;
     * one whose ack fails is not handed over again by this process.
     */
    orchestratorCallbacksAck(runs: Array<{ runId: string; knownAt: string }>): Promise<void> {
        for (const { runId, knownAt } of runs) {
            const known = this.handedCallbacks.get(runId) ?? knownAt;
            this.handedCallbacks.set(runId, Date.parse(known) > Date.parse(knownAt) ? known : knownAt);
        }
        this.callbackSync = this.callbackSync.then(async () => {
            await axios.post(
                `${configuration.serverUrl}/v1/orchestrator/sessions/${encodeURIComponent(this.sessionId)}/callbacks/ack`,
                { runs },
                { headers: this.orchestratorHeaders(), timeout: 30_000 },
            );
            const settled = runs.filter(({ runId, knownAt }) => Date.parse(this.handedCallbacks.get(runId) ?? knownAt) <= Date.parse(knownAt));
            for (const { runId } of settled) {
                this.handedCallbacks.delete(runId);
            }
        }).catch((error) => logger.debug('[API] Acking orchestrator callbacks failed:', error));
        return this.callbackSync;
    }

    isConnected(): boolean {
        return this.socket.connected;
    }

    private rememberToolName(id: string, name: string) {
        this.toolIdToName.set(id, name);
        // Bound map size for long sessions
        if (this.toolIdToName.size > 1000) {
            const iter = this.toolIdToName.keys();
            for (let i = 0; i < 500; i++) {
                const key = iter.next().value;
                if (key) this.toolIdToName.delete(key);
            }
        }
    }

    private rememberSentAcpToolCall(id: string, trimmed: boolean) {
        this.sentAcpToolCallTrimmed.set(id, trimmed);
        if (this.sentAcpToolCallTrimmed.size > 1000) {
            const iter = this.sentAcpToolCallTrimmed.keys();
            for (let i = 0; i < 500; i++) {
                const key = iter.next().value;
                if (key) this.sentAcpToolCallTrimmed.delete(key);
            }
        }
    }

    private buildMessageContent(body: RawJSONLines): MessageContent {
        const sharedImages: SharedImage[] = [];
        // Track tool_use_id → tool name from assistant messages, and trim Edit/Write/MultiEdit inputs
        if (body.type === 'assistant' && body.message?.content && Array.isArray(body.message.content)) {
            // Files the reply shows the user are granted now, while their paths are the agent's own;
            // the copy leaves Claude's record of the message untouched
            const content = body.message.content.map((block: any) => {
                if (block?.type === 'text' && typeof block.text === 'string') {
                    sharedImages.push(...shareMarkdownImages(this.sessionId, this.metadata?.path, block.text));
                }
                return block?.type === 'tool_use' && isSendFileToolName(block.name)
                    ? { ...block, input: shareSendFileInput(this.sessionId, this.metadata?.path, block.input) }
                    : block;
            });
            body = { ...body, message: { ...body.message, content } };
            let needsInputTrim = false;
            for (const block of content) {
                if (block.type === 'tool_use' && block.id && block.name) {
                    this.rememberToolName(block.id, block.name);
                    // Claude tool calls never pass through sendAgentMessage — register here so the
                    // app can preview images it reads, subagents included.
                    registerToolImageForCall(this.sessionId, this.metadata?.path, block.name, block.id, block.input);
                    if (INPUT_TRIMMABLE_TOOLS.has(block.name)) {
                        needsInputTrim = true;
                    }
                }
            }
            // Trim large tool_use inputs (Edit/Write/MultiEdit) and save to diffStore
            if (needsInputTrim) {
                body = this.trimToolUseInputs(body);
            }
        }

        // Trim tool result payloads before sending to App
        if (body.type === 'user') {
            body = this.trimToolResultPayload(body);
        }

        // Claude Code records the post-compaction summary as a user message carrying
        // isCompactSummary. It is not something the user typed, so the flag rides along in meta and
        // the app leaves it off the conversation minimap while the list keeps showing it.
        const isCompactSummary = body.type === 'user' && body.isCompactSummary === true;

        // Check if body is a user message (not sidechain or meta)
        if (body.type === 'user' && body.isSidechain !== true && body.isMeta !== true) {
            // Handle string content directly
            if (typeof body.message.content === 'string') {
                if (this.isSyntheticTaskNotification(body.message.content)) {
                    return {
                        role: 'agent',
                        content: {
                            type: 'output',
                            data: body
                        },
                        meta: {
                            sentFrom: 'cli'
                        }
                    };
                }
                if (!isCompactSummary) {
                    this.maybeSetInitialTitleFromUserText(body.message.content);
                }
                return {
                    role: 'user',
                    content: {
                        type: 'text',
                        text: body.message.content
                    },
                    meta: {
                        sentFrom: 'cli',
                        ...(isCompactSummary ? { isCompactSummary: true } : {})
                    }
                };
            }
            // Handle array content - extract text from text items (Claude sometimes converts string to array)
            else if (Array.isArray(body.message.content)) {
                const textParts: string[] = [];
                for (const item of body.message.content) {
                    if (item && typeof item === 'object' && item.type === 'text' && typeof item.text === 'string') {
                        textParts.push(item.text);
                    }
                }
                // Only treat as user message if we extracted some text (not just tool_results)
                if (textParts.length > 0) {
                    const joined = textParts.join('\n');
                    if (!isCompactSummary) {
                        this.maybeSetInitialTitleFromUserText(joined);
                    }
                    return {
                        role: 'user',
                        content: {
                            type: 'text',
                            text: joined
                        },
                        meta: {
                            sentFrom: 'cli',
                            ...(isCompactSummary ? { isCompactSummary: true } : {})
                        }
                    };
                }
                // Fallback to agent message for tool results
                return {
                    role: 'agent',
                    content: {
                        type: 'output',
                        data: body
                    },
                    meta: {
                        sentFrom: 'cli'
                    }
                };
            }
            // Unknown content type, wrap as agent message
            return {
                role: 'agent',
                content: {
                    type: 'output',
                    data: body
                },
                meta: {
                    sentFrom: 'cli'
                }
            };
        }
        // Wrap Claude messages in the expected format
        return {
            role: 'agent',
            content: {
                type: 'output',
                data: body  // This wraps the entire Claude message
            },
            meta: {
                sentFrom: 'cli',
                ...(sharedImages.length ? { sharedImages } : {})
            }
        };
    }

    /**
     * Claude can emit background task completion payloads as synthetic user strings.
     * These are internal notifications, not real human input.
     */
    private isSyntheticTaskNotification(content: string): boolean {
        const text = content.trim();
        return text.startsWith('<task-notification>') && text.includes('</task-notification>');
    }

    /**
     * Trim large, unused fields from tool_result messages before sending to App.
     * Returns a shallow copy with trimmed toolUseResult and message.content.
     */
    private trimToolResultPayload(body: RawJSONLines): RawJSONLines {
        if (body.type !== 'user') return body;

        const content = body.message?.content;
        if (!Array.isArray(content)) return body;

        // Find tool_result items and resolve tool names
        let needsTrim = false;
        for (const block of content) {
            if (block.type === 'tool_result' && block.tool_use_id && this.toolIdToName.has(block.tool_use_id)) {
                needsTrim = true;
                break;
            }
        }
        if (!needsTrim) return body;

        // Shallow-copy to avoid mutating the original
        const trimmedContent = content.map((block: any) => {
            if (block.type !== 'tool_result' || !block.tool_use_id) return block;
            const toolName = this.toolIdToName.get(block.tool_use_id);
            if (!toolName) return block;
            return {
                ...block,
                content: trimToolResultContent(toolName, block.content),
            };
        });

        // Trim toolUseResult (the primary data source for App's tool.result).
        // sdkToLogConverter's 'tool_result' path produces exactly one tool_result
        // block per message, so using find() is safe here.
        const anyBody = body as any;
        let trimmedTUR = anyBody.toolUseResult ?? anyBody.tool_use_result;
        const firstToolResult = content.find((b: any) => b.type === 'tool_result' && b.tool_use_id);
        if (firstToolResult && trimmedTUR !== undefined) {
            const toolName = this.toolIdToName.get(firstToolResult.tool_use_id);
            if (toolName) {
                trimmedTUR = trimToolUseResult(toolName, trimmedTUR, this.sessionId, firstToolResult.tool_use_id);
            }
        }

        return {
            ...anyBody,
            message: {
                ...body.message,
                content: trimmedContent,
            },
            ...(trimmedTUR !== undefined ? { toolUseResult: trimmedTUR } : {}),
        };
    }

    /**
     * Trim large tool_use inputs (Edit/Write/MultiEdit) from assistant messages.
     * Saves full content to diffStore, replaces input with lightweight metadata.
     */
    private trimToolUseInputs(body: RawJSONLines): RawJSONLines {
        const content = (body as any).message?.content;
        if (!Array.isArray(content)) return body;

        const trimmedContent = content.map((block: any) => {
            if (block.type !== 'tool_use' || !INPUT_TRIMMABLE_TOOLS.has(block.name)) return block;
            return trimToolUseInput(block, this.sessionId);
        });

        return {
            ...(body as any),
            message: {
                ...(body as any).message,
                content: trimmedContent,
            },
        };
    }

    /**
     * Flush pending outbox messages to the v3 HTTP API.
     * Called by sendSync (InvalidateSync) which provides coalescing and retry with backoff.
     */
    private async flushOutbox() {
        if (this.pendingOutbox.length === 0) {
            return;
        }

        // Cap each request at the server's per-request limit (v3 messages route
        // rejects >200 with a 400). Sending the whole outbox unbounded would make
        // an oversized backlog fail validation forever, since we only clear on
        // success — the request would retry the same rejected batch indefinitely.
        const batch = this.pendingOutbox.slice(0, MAX_OUTBOX_BATCH_SIZE);
        const response = await axios.post<{ messages?: Array<{ id: string; seq: number; localId: string; createdAt: number }> }>(
            `${configuration.serverUrl}/v3/sessions/${encodeURIComponent(this.sessionId)}/messages`,
            {
                messages: batch
            },
            {
                headers: {
                    'Authorization': `Bearer ${this.token}`,
                    'Content-Type': 'application/json',
                },
                timeout: 60000
            }
        );

        // Only clear after successful response
        this.pendingOutbox.splice(0, batch.length);

        const flushedMessages = response.data?.messages ?? [];
        for (const { id, seq, localId } of flushedMessages) {
            const anchor: SessionMessageAnchor = { id, seq, ...(localId ? { localId } : {}) };
            this.recordObservedMessageAnchor(anchor);
            const anchorMeta = this.pendingOutboxAnchorMeta.get(localId);
            if (anchorMeta?.isAgentReplyText && anchorMeta.turnEpoch === this.activeTurnEpoch) {
                if (
                    !this.lastFlushedTurnTextAnchor
                    || this.lastFlushedTurnTextAnchor.turnEpoch !== anchorMeta.turnEpoch
                    || seq >= this.lastFlushedTurnTextAnchor.anchor.seq
                ) {
                    this.lastFlushedTurnTextAnchor = { turnEpoch: anchorMeta.turnEpoch, anchor };
                }
            }
        }

        this.messageArchive.append(flushedMessages.flatMap(({ id, seq, localId, createdAt }) => {
            const searchable = this.pendingArchive.get(localId);
            return searchable ? [{ type: 'message' as const, ...searchable, id, seq, localId, createdAt }] : [];
        }));
        batch.forEach((item) => {
            this.pendingArchive.delete(item.localId);
            this.pendingOutboxAnchorMeta.delete(item.localId);
        });

        // More than one batch was queued — keep draining the remainder.
        if (this.pendingOutbox.length > 0) {
            this.sendSync.invalidate();
        }
    }

    /**
     * Enqueue a message for reliable delivery via the v3 HTTP outbox.
     *
     * An agent text is held back until the next message shows it isn't the turn's last,
     * the turn ends (it then goes out marked `turnEnd`, so the app settles the turn
     * together with it instead of on a later heartbeat), or TURN_END_HOLD_MAX_MS passes.
     */
    private enqueueMessage(content: unknown) {
        // The turn's reader said it doesn't show thinking, so don't spend the upload on it
        if (this.suppressThinkingUpload && isThinkingOnly(content)) {
            return;
        }
        this.notifyScheduledTaskActivity();
        if (this.heldText && isTurnBookkeeping(content)) {
            this.heldText.trailing.push(content);
            return;
        }
        this.releaseHeldText(false);
        if (isAgentText(content)) {
            const timer = setTimeout(() => this.releaseHeldText(false), TURN_END_HOLD_MAX_MS).unref();
            this.heldText = { content, trailing: [], timer };
            return;
        }
        this.pushOutbox(content);
    }

    private releaseHeldText(turnEnd: boolean) {
        const held = this.heldText;
        if (!held) return;
        this.heldText = null;
        clearTimeout(held.timer);
        this.pushOutbox(turnEnd ? { ...held.content, meta: { ...held.content.meta, turnEnd: true } } : held.content);
        held.trailing.forEach((content) => this.pushOutbox(content));
    }

    /** Encrypt a message and put it on the v3 HTTP outbox. */
    private pushOutbox(content: unknown) {
        const encrypted = encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, content));
        const localId = randomUUID();
        const searchable = extractSearchableMessage(content);
        if (searchable) this.pendingArchive.set(localId, searchable);
        this.pendingOutboxAnchorMeta.set(localId, {
            isAgentReplyText: isAgentReplyText(content),
            turnEpoch: this.activeTurnEpoch,
        });
        this.pendingOutbox.push({
            content: encrypted,
            localId,
            kind: messageKind(content),
            landmark: messageLandmark(content, this.toolIdToName),
        });
        this.sendSync.invalidate();
    }

    private postSendProcessing(body: RawJSONLines) {
        // Track usage and model from assistant messages
        if (body.type === 'assistant') {
            // Don't update model metadata from subagent messages (e.g. Explore uses Haiku)
            // to avoid misleading the user into thinking the main session switched models
            const isSidechain = (body as any).isSidechain === true;
            if (body.message?.usage) {
                try {
                    this.sendUsageData(body.message.usage, isSidechain ? undefined : body.message.model);
                } catch (error) {
                    logger.debug('[SOCKET] Failed to send usage data:', error);
                }
            } else if (!isSidechain && body.message?.model) {
                this.updateModelMetadata(body.message.model);
            }
        }

        // Update metadata with summary if this is a summary message
        if (body.type === 'summary' && 'summary' in body && 'leafUuid' in body) {
            this.updateMetadata((metadata) => {
                // Skip auto-update if user has pinned the title
                if (metadata.summaryPinned) {
                    logger.debug('[SOCKET] Skipping summary update: title is pinned by user');
                    return metadata;
                }

                const newSummary = body.summary as string;
                const currentSummary = metadata.summary?.text;

                // Check if new summary is just the directory name
                const dirName = metadata.path?.split(/[\\/]/).filter(Boolean).pop();
                const isNewSummaryDirName = dirName && newSummary === dirName;

                // If new summary is directory name and we already have a better title, keep the current one
                if (isNewSummaryDirName && currentSummary && currentSummary !== dirName) {
                    logger.debug('[SOCKET] Skipping summary update: new summary is directory name but current title is better', {
                        newSummary,
                        currentSummary,
                        dirName
                    });
                    return metadata;
                }

                return {
                    ...metadata,
                    summary: {
                        text: newSummary,
                        updatedAt: Date.now()
                    }
                };
            });
        }
    }

    /**
     * Send message to session
     * @param body - Message body (can be MessageContent or raw content for agent messages)
     */
    sendClaudeSessionMessage(body: RawJSONLines) {
        const content = this.buildMessageContent(body);
        if (content.role === 'agent') {
            this.turn ??= randomUUID();
            content.meta = { ...content.meta, turn: this.turn };
        }

        logger.debugLargeJson('[SOCKET] Sending message through socket:', content)

        // Deliver via v3 HTTP outbox (sole delivery path — no socket emit to avoid duplicates)
        this.enqueueMessage(content);

        if (this.scheduledTaskBootstrap && !this.scheduledTaskCompleted && body.type === 'assistant') {
            const msgContent = (body as any)?.message?.content;
            if (Array.isArray(msgContent)) {
                const textParts = msgContent
                    .filter((block: any) => block?.type === 'text' && typeof block.text === 'string')
                    .map((block: any) => block.text);
                if (textParts.length > 0) {
                    this.recordScheduledTaskAgentText(textParts.join('\n'));
                }
            } else if (typeof msgContent === 'string') {
                this.recordScheduledTaskAgentText(msgContent);
            }
        }

        this.postSendProcessing(body);
    }

    /** The agent has ended its turn: the next message it sends opens a new one. */
    endTurn() {
        this.turn = null;
        // A turn nobody has opened yet starts from the default: thinking goes out
        this.suppressThinkingUpload = false;
    }

    async sendClaudeSessionMessageBatch(messages: ClaudeBackfillItem[], mode: 'replace' | 'append' = 'append') {
        if (!this.socket.connected) {
            logger.debug('[API] Socket not connected, cannot send Claude session message batch. Messages will be lost:', { count: messages.length });
            return { result: 'error' as const };
        }

        const payload = messages.map((item) => {
            const content = 'message' in item ? this.buildMessageContent(item.message) : item.content;
            const encrypted = encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, content));
            return {
                message: encrypted,
                localId: item.localId
            };
        });

        const response = await this.socket.emitWithAck('message-batch', {
            sid: this.sessionId,
            messages: payload,
            mode
        });

        if (response?.result === 'success') {
            for (const item of messages) {
                if ('message' in item) {
                    this.postSendProcessing(item.message);
                }
            }
        }

        return response;
    }

    sendCodexMessage(body: any) {
        if (body?.type === 'tool-call' && typeof body.callId === 'string' && typeof body.name === 'string') {
            this.rememberToolName(body.callId, body.name);
        }
        let content = {
            role: 'agent',
            content: {
                type: 'codex',
                data: body  // This wraps the entire Claude message
            },
            meta: {
                sentFrom: 'cli'
            }
        };

        // Deliver via v3 HTTP outbox (sole delivery path — no socket emit to avoid duplicates)
        this.enqueueMessage(content);

        if (body?.type === 'message' && typeof body?.message === 'string') {
            this.recordScheduledTaskAgentText(body.message);
        }
    }

    /**
     * Send a generic agent message to the session using ACP (Agent Communication Protocol) format.
     * Works for any agent type (Claude, Codex, Gemini, etc.) - CLI normalizes to unified ACP format.
     * 
     * @param provider - The agent provider sending the message (e.g., 'claude', 'codex', 'gemini')
     * @param body - The message payload (type: 'message' | 'reasoning' | 'tool-call' | 'tool-result')
     */
    sendAgentMessage(provider: ACPProvider, body: ACPMessageData) {
        if (body.type === 'tool-call') {
            registerToolImageForCall(this.sessionId, this.metadata?.path, body.name, body.callId, body.input);
            // A minimap landmark is decided at send time, and its result names a callId, not a tool
            this.rememberToolName(body.callId, body.name);
            // An ACP agent's edits go out trimmed as Claude's do: the chat shows the file and its
            // line counts, the diff is fetched when the row is opened
            if (INPUT_TRIMMABLE_TOOLS.has(body.name)) {
                body = { ...body, input: trimToolUseInput({ type: 'tool_use', id: body.callId, name: body.name, input: body.input }, this.sessionId).input };
            }
            if (isSendFileToolName(body.name)) {
                body = { ...body, input: shareSendFileInput(this.sessionId, this.metadata?.path, body.input) };
            }
            this.rememberSentAcpToolCall(body.callId, (body.input as { _trimmed?: unknown } | null)?._trimmed === true);
        } else if (body.type === 'permission-request') {
            this.rememberToolName(body.permissionId, body.toolName);
            const wasSent = this.sentAcpToolCallTrimmed.has(body.permissionId);
            const wasTrimmed = this.sentAcpToolCallTrimmed.get(body.permissionId) === true;
            // Interactive permission UI is driven by agentState.requests, not chat messages.
            // If a tool-call for this ID was already sent and either is not an edit tool or was
            // already trimmed, suppress the redundant permission-request without touching diffStore.
            if (wasSent && (wasTrimmed || !INPUT_TRIMMABLE_TOOLS.has(body.toolName))) {
                return;
            }
            const trimmedOptions = INPUT_TRIMMABLE_TOOLS.has(body.toolName)
                ? trimEditPermissionOptions(body.toolName, body.permissionId, body.options, this.sessionId)
                : body.options;
            const nowTrimmed = ((trimmedOptions as { input?: { _trimmed?: unknown } } | null)?.input)?._trimmed === true;
            if (wasSent && !nowTrimmed) {
                return;
            }
            body = { ...body, options: trimmedOptions };
            this.rememberSentAcpToolCall(body.permissionId, nowTrimmed);
        } else if (body.type === 'tool-result') {
            const toolName = this.toolIdToName.get(body.callId);
            if (toolName) {
                body = { ...body, output: trimAcpToolResultOutput(toolName, body.output, body.isError) };
            }
        }
        const sharedImages = body.type === 'message' ? shareMarkdownImages(this.sessionId, this.metadata?.path, body.message) : [];
        if (body.type === 'token_count' && typeof body.model === 'string') {
            this.updateModelMetadata(body.model);
        }

        this.turn ??= randomUUID();
        let content = {
            role: 'agent',
            content: {
                type: 'acp',
                provider,
                data: body
            },
            meta: {
                sentFrom: 'cli',
                turn: this.turn,
                ...(sharedImages.length ? { sharedImages } : {})
            }
        };

        logger.debug(`[SOCKET] Sending ACP message from ${provider}:`, { type: body.type, hasMessage: 'message' in body });

        // Deliver via v3 HTTP outbox (sole delivery path — no socket emit to avoid duplicates)
        this.enqueueMessage(content);

        if (body?.type === 'message' && typeof body?.message === 'string') {
            this.recordScheduledTaskAgentText(body.message);
        }

        // The turn's own end goes out under it; whatever the agent sends next opens a new one.
        if (body.type === 'task_complete' || body.type === 'turn_aborted') {
            this.endTurn();
        }
    }

    /**
     * Send a post-compaction summary message so the app renders the collapsible
     * compaction summary row without indexing it in search or placing it on the minimap.
     */
    sendCompactSummary(summary: string) {
        const content = {
            role: 'user',
            content: {
                type: 'text',
                text: summary,
            },
            meta: {
                sentFrom: 'cli',
                isCompactSummary: true,
            },
        };
        logger.debug('[SOCKET] Sending compact summary', { chars: summary.length });
        this.enqueueMessage(content);
    }

    /**
     * Send a batch of pre-built message content objects for backfill (session resume/copy).
     * Each item.content should be a complete message object (role + content) ready to encrypt.
     * Works for any agent type (Codex, Gemini, etc.) — caller builds the message format.
     */
    async sendBackfillBatch(
        messages: { content: unknown; localId: string }[],
        mode: 'replace' | 'append' = 'append',
    ) {
        if (!this.socket.connected) {
            logger.debug(`[API] Socket not connected, cannot send backfill batch (${messages.length} messages)`);
            return { result: 'error' as const };
        }

        const toolNames = new Map<string, string>();
        const payload = messages.map((item) => {
            const encrypted = encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, item.content));
            return {
                message: encrypted,
                localId: item.localId,
                kind: messageKind(item.content),
                landmark: messageLandmark(item.content, toolNames),
            };
        });

        logger.debug(`[SOCKET] Sending backfill batch: ${messages.length} messages, mode=${mode}`);

        const response = await this.socket.emitWithAck('message-batch', {
            sid: this.sessionId,
            messages: payload,
            mode,
        });

        return response;
    }

    sendSessionEvent(event: {
        type: 'switch', mode: 'local' | 'remote'
    } | {
        type: 'message', message: string
    } | {
        type: 'permission-mode-changed', mode: 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan'
    } | {
        type: 'ready', silent?: boolean
    }, id?: string) {
        if (event.type === 'permission-mode-changed' && typeof event.mode === 'string' && event.mode.trim()) {
            this.lastObservedPermissionMode = event.mode.trim();
        }
        let outgoingEvent = event;
        if (event.type === 'ready' && this.consumePendingSelfTurnDismissal('suppressReadyNotification')) {
            outgoingEvent = { ...event, silent: true };
        }
        let content = {
            role: 'agent',
            content: {
                id: id ?? randomUUID(),
                type: 'event',
                data: outgoingEvent
            }
        };
        const encrypted = encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, content));
        this.socket.emit('message', {
            sid: this.sessionId,
            message: encrypted
        });
    }

    /**
     * Send a ping message to keep the connection alive.
     *
     * Going idle waits for the outbox: messages travel over HTTP and the
     * heartbeat over the socket, so an idle sent right away reaches the app
     * before the turn's last message, and the server dispatches a queued prompt
     * ahead of it. The held text goes out first, marked as ending the turn, which
     * the app settles on. Until the drain settles no heartbeat goes out, as a
     * thinking one would undo that; going busy again drops the pending idle.
     *
     * A turn's end is when an orchestrator callback owed meanwhile can be handed over.
     */
    keepAlive(thinking: boolean, mode: 'local' | 'remote') {
        const turnEnded = this.thinking && !thinking;
        if (thinking && !this.thinking) {
            void this.finalizePendingTurnNoticeAnchor();
            this.activeTurnEpoch += 1;
            this.lastFlushedTurnTextAnchor = null;
            this.clearPendingSelfTurnDismissal();
            if (this.scheduledTaskCompleted) {
                this.scheduledTaskUserIntervened = true;
                setScheduledTaskCompletionPushPolicy(null);
            }
            if (this.getSubsessionMetadata()) {
                this.subsessionTurnActive = true;
            }
        }
        this.thinking = thinking;
        if (turnEnded) {
            this.pullOrchestratorCallbacks();
            this.pullSubsessionCallbacks();
        }
        if (thinking || !this.reportedThinking) {
            this.idleDrain = null;
            this.reportedThinking = thinking;
            this.emitAlive(thinking, mode);
            return;
        }
        if (this.idleDrain) return;
        this.releaseHeldText(true);
        const drain = Promise.race([
            Promise.all([this.sendSync.invalidateAndAwait(), ...this.steerReports]),
            new Promise((resolve) => setTimeout(resolve, IDLE_DRAIN_MAX_MS).unref()),
        ]);
        this.idleDrain = drain;
        void drain.then(() => {
            if (this.idleDrain !== drain) return;
            this.idleDrain = null;
            this.reportedThinking = false;
            this.emitAlive(false, mode);
            if (turnEnded) {
                void this.finalizePendingTurnNoticeAnchor();
                this.reportScheduledTaskCompleted();
                this.reportSubsessionOutcome('completed');
            }
        });
    }

    private emitAlive(thinking: boolean, mode: 'local' | 'remote') {
        if (isDebug()) {
            logger.debug(`[API] Sending keep alive message: ${thinking}`);
        }
        this.socket.volatile.emit('session-alive', {
            sid: this.sessionId,
            time: Date.now(),
            thinking,
            mode
        });
    }

    /**
     * Send session death message
     */
    sendSessionDeath() {
        this.socket.emit('session-end', { sid: this.sessionId, time: Date.now() });
    }

    /**
     * Send a generic usage report to the server for any provider
     */
    sendUsageReport(report: { key: string; tokens: { total: number; [key: string]: number }; cost: { total: number; [key: string]: number } }) {
        logger.debugLargeJson('[SOCKET] Sending usage report:', report);
        this.socket.emit('usage-report', {
            key: report.key,
            sessionId: this.sessionId,
            tokens: report.tokens,
            cost: report.cost,
        }, (response) => {
            if (!response?.success) {
                logger.debug('[SOCKET] Usage report rejected by server', {
                    key: report.key,
                    sessionId: this.sessionId,
                    error: response?.error || 'unknown error',
                });
            }
        });
    }

    /**
     * Send usage data to the server
     */
    sendUsageData(usage: Usage, model?: string) {
        this.updateModelMetadata(model);

        const totalTokens = usage.input_tokens + usage.output_tokens + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
        this.sendUsageReport({
            key: 'claude-session',
            tokens: {
                total: totalTokens,
                input: usage.input_tokens,
                output: usage.output_tokens,
                cache_creation: usage.cache_creation_input_tokens || 0,
                cache_read: usage.cache_read_input_tokens || 0
            },
            // Not tracked; the server still requires a total.
            cost: { total: 0 },
        });
    }

    private updateModelMetadata(model?: string | null): void {
        const normalized = typeof model === 'string' ? model.trim() : '';
        if (!normalized) {
            return;
        }

        const currentModel = this.metadata?.model?.trim() ?? '';
        if (normalized === this.syncedModel && currentModel === normalized) {
            return;
        }

        this.syncedModel = normalized;
        this.updateMetadata((currentMetadata) => {
            if (currentMetadata.model === normalized) {
                return currentMetadata;
            }
            return {
                ...currentMetadata,
                model: normalized,
            };
        });
    }

    /**
     * Seed the session title from the first user message when no custom title exists.
     * Runs at most once per session; skipped when HAPPY_SESSION_TITLE was set at spawn
     * (copy/resume/DooTask), when a summary is already present, or when the user has
     * pinned the title. Subsequent AI-generated summaries still replace this seed.
     */
    private maybeSetInitialTitleFromUserText(text: string): void {
        if (this.initialTitleSet) return;
        if (this.metadata?.summaryPinned) {
            this.initialTitleSet = true;
            this.allowSummaryOverwriteForNextSeed = false;
            return;
        }

        const allowOverwrite = this.allowSummaryOverwriteForNextSeed;
        const hasCustomTitle = !allowOverwrite && (
            !!this.metadata?.summary
            || !!process.env.HAPPY_SESSION_TITLE?.trim()
        );
        if (hasCustomTitle) {
            this.initialTitleSet = true;
            return;
        }

        const normalized = text.trim().replace(/\s+/g, ' ');
        if (!normalized || normalized.startsWith('/')) return;

        const chars = [...normalized];
        const MAX_CODEPOINTS = 50;
        const title = chars.length <= MAX_CODEPOINTS
            ? normalized
            : chars.slice(0, MAX_CODEPOINTS).join('') + '…';

        this.initialTitleSet = true;
        this.allowSummaryOverwriteForNextSeed = false;
        this.updateMetadata((metadata) => {
            if (metadata.summaryPinned) return metadata;
            if (!allowOverwrite && metadata.summary) return metadata;
            return { ...metadata, summary: { text: title, updatedAt: Date.now() } };
        });
    }

    /**
     * Reset the initial first-prompt title seed flag after a context clear (`/clear` or `/new`),
     * so the next user message in an unpinned session immediately refreshes the seed title.
     */
    resetInitialTitleSeed(): void {
        if (this.metadata?.summaryPinned) {
            return;
        }
        this.initialTitleSet = false;
        this.allowSummaryOverwriteForNextSeed = true;
    }

    /**
     * Rename this session's title directly (used by `happy session rename`) and notify live
     * provider adapters (Claude / Codex) via `'title-changed'` so local CLI history stays in sync.
     */
    async renameSessionTitle(
        rawTitle: string,
        options: { pinned?: boolean } = {},
    ): Promise<{ title: string; pinned: boolean }> {
        const title = rawTitle.trim().replace(/\s+/g, ' ');
        if (!title) {
            throw new Error('Title must not be empty');
        }
        const pinned = options.pinned ?? true;
        await this.updateMetadataAndWait((metadata) => ({
            ...metadata,
            summary: { text: title, updatedAt: Date.now() },
            summaryPinned: pinned,
        }));
        this.initialTitleSet = true;
        this.emit('title-changed', { title, pinned, source: 'cli' as const });
        return { title, pinned };
    }

    /**
     * Update session metadata and wait until the update is acknowledged by the server.
     */
    async updateMetadataAndWait(handler: (metadata: Metadata) => Metadata): Promise<void> {
        await this.metadataLock.inLock(async () => {
            for (let attempt = 1; attempt <= ApiSessionClient.MAX_METADATA_UPDATE_ATTEMPTS; attempt += 1) {
                const next = handler(this.metadata!);
                if (next === this.metadata) {
                    return;
                }
                const updated = stripCapabilitiesFromMetadata(next);
                recordSessionBinding(this.sessionId, updated);
                this.persistResumeSnapshot(updated);
                const expectedVersion = this.metadataVersion;
                const encodedMetadata = encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, updated));
                const pending = {
                    expectedVersion,
                    encodedMetadata,
                    title: updated.summary?.text?.trim() || null,
                    pinned: updated.summaryPinned === true,
                };
                this.pendingLocalMetadataUpdate = pending;
                let shouldRetryMismatch = false;
                try {
                    const answer = await this.socket.emitWithAck('update-metadata', {
                        sid: this.sessionId,
                        expectedVersion,
                        metadata: encodedMetadata,
                    });
                    if (answer.result === 'success') {
                        if (answer.version >= this.metadataVersion) {
                            this.metadata = decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(answer.metadata));
                            this.metadataVersion = answer.version;
                            this.syncedModel = this.metadata?.model?.trim() || null;
                        }
                        void this.syncOwnPeerDirectoryEntry();
                        return;
                    }
                    if (answer.result === 'version-mismatch') {
                        if (this.pendingLocalMetadataUpdate === pending) {
                            this.pendingLocalMetadataUpdate = null;
                        }
                        this.adoptServerMetadata(answer.metadata, answer.version);
                        if (attempt < ApiSessionClient.MAX_METADATA_UPDATE_ATTEMPTS) {
                            shouldRetryMismatch = true;
                        } else {
                            throw new Error('Metadata version mismatch');
                        }
                    } else {
                        throw new Error('Failed to update session metadata');
                    }
                } finally {
                    if (this.pendingLocalMetadataUpdate === pending) {
                        this.pendingLocalMetadataUpdate = null;
                    }
                }
                if (shouldRetryMismatch) {
                    await delay(Math.min(50 * attempt, 250));
                }
            }
        });
    }

    /**
     * Update session metadata
     * @param handler - Handler function that returns the updated metadata
     */
    updateMetadata(handler: (metadata: Metadata) => Metadata) {
        void this.updateMetadataAsync(handler);
    }

    private updateMetadataAsync(handler: (metadata: Metadata) => Metadata): Promise<void> {
        return this.metadataLock.inLock(async () => {
            await backoff(async () => {
                const next = handler(this.metadata!); // Weird state if metadata is null - should never happen but here we are
                // A handler that changes nothing returns the metadata as it is: skip the round trip, so a
                // run of no-op updates (one per backfilled message) doesn't hold up the ones behind it
                if (next === this.metadata) {
                    return;
                }
                let updated = stripCapabilitiesFromMetadata(next);
                recordSessionBinding(this.sessionId, updated);
                this.persistResumeSnapshot(updated);
                const expectedVersion = this.metadataVersion;
                const encodedMetadata = encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, updated));
                const pending = {
                    expectedVersion,
                    encodedMetadata,
                    title: updated.summary?.text?.trim() || null,
                    pinned: updated.summaryPinned === true,
                };
                this.pendingLocalMetadataUpdate = pending;
                try {
                    const answer = await this.socket.emitWithAck('update-metadata', { sid: this.sessionId, expectedVersion, metadata: encodedMetadata });
                    if (answer.result === 'success') {
                        if (answer.version >= this.metadataVersion) {
                            this.metadata = decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(answer.metadata));
                            this.metadataVersion = answer.version;
                            this.syncedModel = this.metadata?.model?.trim() || null;
                        }
                        void this.syncOwnPeerDirectoryEntry();
                    } else if (answer.result === 'version-mismatch') {
                        if (this.pendingLocalMetadataUpdate === pending) {
                            this.pendingLocalMetadataUpdate = null;
                        }
                        this.adoptServerMetadata(answer.metadata, answer.version);
                        throw new Error('Metadata version mismatch');
                    } else if (answer.result === 'error') {
                        // Hard error - ignore
                    }
                } finally {
                    if (this.pendingLocalMetadataUpdate === pending) {
                        this.pendingLocalMetadataUpdate = null;
                    }
                }
            });
        });
    }

    private async syncOwnPeerDirectoryEntry(): Promise<void> {
        try {
            const accountKey = await this.loadOrchestratorKey();
            if (this.isPeerPrivate()) {
                updatePeerDirectoryCache(accountKey, { removeIds: [this.sessionId] });
                return;
            }
            updatePeerDirectoryCache(accountKey, {
                upsert: [{
                    sessionId: this.sessionId,
                    title: this.metadata?.summary?.text ?? this.metadata?.name ?? null,
                    flavor: this.metadata?.flavor ?? null,
                    machineId: this.metadata?.machineId ?? null,
                    host: this.metadata?.host ?? null,
                    path: this.metadata?.path ?? null,
                    updatedAt: Date.now(),
                }],
            });
        } catch {
            // Best-effort local cache update
        }
    }


    /**
     * Update large session capability/autocomplete data stored separately from metadata.
     */
    updateCapabilities(handler: (capabilities: SessionCapabilities) => SessionCapabilities) {
        this.capabilitiesLock.inLock(async () => {
            await this.ensureCapabilitiesSeeded();
            await backoff(async () => {
                const updated = SessionCapabilitiesSchema.parse(handler(this.capabilities || {}));
                const answer = await this.socket.emitWithAck('update-capabilities', {
                    sid: this.sessionId,
                    expectedVersion: this.capabilitiesVersion,
                    payload: encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, updated))
                });
                if (answer.result === 'success') {
                    this.capabilities = this.decodeCapabilitiesPayload(answer.payload);
                    this.capabilitiesVersion = answer.version;
                } else if (answer.result === 'version-mismatch') {
                    if (answer.version > this.capabilitiesVersion && answer.payload) {
                        this.capabilitiesVersion = answer.version;
                        this.capabilities = this.decodeCapabilitiesPayload(answer.payload);
                    }
                    throw new Error('Capabilities version mismatch');
                } else if (answer.result === 'error') {
                    throw new Error('Capabilities update failed');
                }
            });
        });
    }

    /**
     * Update session agent state
     * @param handler - Handler function that returns the updated agent state
     */
    updateAgentState(handler: (metadata: AgentState) => AgentState) {
        logger.debugLargeJson('Updating agent state', this.agentState);
        this.agentStateLock.inLock(async () => {
            let shouldDismissThisUpdate = false;
            await backoff(async () => {
                const prevRequestIds = new Set(Object.keys(this.agentState?.requests ?? {}));
                let updated = handler(this.agentState || {});
                const prevTaskCompleted = this.agentState?.taskCompleted ?? 0;
                const nextTaskCompleted = typeof updated?.taskCompleted === 'number' ? updated.taskCompleted : 0;
                if (
                    !shouldDismissThisUpdate
                    && nextTaskCompleted > prevTaskCompleted
                    && this.pendingSelfTurnDismissal?.dismissTaskCompleted
                ) {
                    shouldDismissThisUpdate = true;
                    // `taskCompleted` is the final turn-end signal; clear any remaining
                    // flags so nothing leaks into a future turn.
                    this.clearPendingSelfTurnDismissal();
                }
                if (shouldDismissThisUpdate && nextTaskCompleted > (this.metadata?.completionDismissedAt ?? 0)) {
                    try {
                        await this.updateMetadataAsync((current) => ({
                            ...current,
                            completionDismissedAt: Math.max(nextTaskCompleted, current.completionDismissedAt ?? 0),
                        }));
                    } catch (error) {
                        logger.debug('[API] Failed to advance completionDismissedAt for self-dismissed turn:', error);
                    }
                }
                const answer = await this.socket.emitWithAck('update-state', { sid: this.sessionId, expectedVersion: this.agentStateVersion, agentState: updated ? encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, updated)) : null });
                if (answer.result === 'success') {
                    this.agentState = answer.agentState ? decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(answer.agentState)) : null;
                    this.agentStateVersion = answer.version;
                    logger.debug('Agent state updated', this.agentState);
                    this.handleSubsessionApprovalStateTransition(prevRequestIds, this.agentState?.requests ?? {});
                } else if (answer.result === 'version-mismatch') {
                    if (answer.version > this.agentStateVersion) {
                        this.agentStateVersion = answer.version;
                        this.agentState = answer.agentState ? decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(answer.agentState)) : null;
                    }
                    throw new Error('Agent state version mismatch');
                } else if (answer.result === 'error') {
                    // console.error('Agent state update error', answer);
                    // Hard error - ignore
                }
            });
        });
    }

    /**
     * Wait for both the HTTP outbox and socket buffer to flush.
     * Routes through sendSync to avoid concurrent flushOutbox() calls.
     */
    async flush(): Promise<void> {
        this.releaseHeldText(false);
        // Drain HTTP outbox through sendSync (serialized, no concurrent splice races)
        try {
            await this.sendSync.invalidateAndAwait();
        } catch (error) {
            logger.debug('[API] flush: outbox flush failed, some messages may be lost:', error);
        }

        // Then wait for socket buffer
        if (!this.socket.connected) {
            return;
        }
        return new Promise((resolve) => {
            this.socket.emit('ping', () => {
                resolve();
            });
            setTimeout(() => {
                resolve();
            }, 10000);
        });
    }

    async getRuntimeFeatureFlags(forceRefresh?: boolean): Promise<CliRuntimeFeatureFlags> {
        return getCliRuntimeFeatureFlags(this.token, { forceRefresh });
    }

    async getCrossMachinePolicy(forceRefresh?: boolean): Promise<CrossMachinePolicy> {
        return getCrossMachinePolicy(this.token, { forceRefresh });
    }

    private settleCrossMachineApprovalState(
        requestId: string,
        outcome: {
            status: 'approved' | 'denied' | 'canceled';
            reason?: string;
            mode?: PermissionMode;
            allowedTools?: string[];
            decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort';
        },
    ): void {
        this.updateAgentState((currentState) => {
            const request = currentState.requests?.[requestId];
            if (!request) return currentState;
            const remaining = { ...currentState.requests };
            delete remaining[requestId];
            return {
                ...currentState,
                requests: remaining,
                completedRequests: {
                    ...currentState.completedRequests,
                    [requestId]: {
                        tool: request.tool,
                        createdAt: request.createdAt,
                        completedAt: Date.now(),
                        ...outcome,
                    },
                },
            };
        });
    }

    /**
     * Request interactive user approval in the app for a cross-machine action
     * (triggered when a cross-machine firewall rule evaluates to `'ask'`).
     * Works independently of the agent's own permission handler and YOLO mode.
     */
    async requestCrossMachineApproval(
        payload: CrossMachineAuthRequestPayload,
        opts?: { signal?: AbortSignal },
    ): Promise<{ approved: boolean; decision?: string; reason?: string }> {
        if (opts?.signal?.aborted) {
            return { approved: false, decision: 'canceled', reason: 'aborted' };
        }

        const requestId = `xmp_${randomUUID()}`;
        const createdAt = Date.now();

        return new Promise((resolve) => {
            const onAbort = () => {
                if (!this.pendingCrossMachineApprovals.delete(requestId)) {
                    return;
                }
                this.settleCrossMachineApprovalState(requestId, {
                    status: 'canceled',
                    reason: 'aborted',
                });
                resolve({ approved: false, decision: 'canceled', reason: 'aborted' });
            };

            this.pendingCrossMachineApprovals.set(requestId, {
                resolve: (outcome) => {
                    opts?.signal?.removeEventListener('abort', onAbort);
                    resolve(outcome);
                },
            });

            opts?.signal?.addEventListener('abort', onAbort, { once: true });

            this.updateAgentState((currentState) => ({
                ...currentState,
                requests: {
                    ...currentState.requests,
                    [requestId]: {
                        tool: CROSS_MACHINE_AUTH_TOOL_NAME,
                        arguments: payload,
                        createdAt,
                    },
                },
            }));

            if (!this.isNotificationsMuted() && this.token) {
                try {
                    if (!this.crossMachinePushClient) {
                        this.crossMachinePushClient = new PushNotificationClient(this.token, configuration.serverUrl);
                    }
                    this.crossMachinePushClient.sendToAllDevices(
                        'Cross-Machine Authorization',
                        payload.summary,
                        {
                            sessionId: this.sessionId,
                            requestId,
                            tool: CROSS_MACHINE_AUTH_TOOL_NAME,
                            type: 'permission_request',
                        },
                    );
                } catch {
                    // Best-effort push notification
                }
            }
        });
    }

    // ─── Cross-Session Peer Protocol (`happy session`) ────────────────────

    isPeerPrivate(): boolean {
        if (this.peerPrivateOverride !== null) {
            return this.peerPrivateOverride;
        }
        return isSessionPeerPrivate(this.metadata);
    }

    async setPeerPrivacy(isPrivate: boolean): Promise<boolean> {
        const nextAccess = isPrivate ? 'private' : 'default';
        this.peerPrivateOverride = isPrivate;
        try {
            await this.updateMetadataAsync((current) => ({ ...current, peerAccess: nextAccess }));
            return this.isPeerPrivate();
        } finally {
            this.peerPrivateOverride = null;
        }
    }

    isNotificationsMuted(): boolean {
        if (this.notificationsMutedOverride !== null) {
            return this.notificationsMutedOverride;
        }
        if (typeof this.metadata?.notificationsMuted === 'boolean') {
            return this.metadata.notificationsMuted;
        }
        const subMeta = this.getSubsessionMetadata();
        return isSessionNotificationsMuted({
            metadata: {
                notificationsMuted: this.metadata?.notificationsMuted,
                subsession: subMeta ?? this.metadata?.subsession,
            },
        });
    }

    async setNotificationsMuted(muted: boolean): Promise<boolean> {
        this.notificationsMutedOverride = muted;
        try {
            await this.updateMetadataAsync((current) => ({ ...current, notificationsMuted: muted }));
            return this.isNotificationsMuted();
        } finally {
            this.notificationsMutedOverride = null;
        }
    }

    private armPendingSelfTurnDismissal(): void {
        this.pendingSelfTurnDismissal = {
            suppressReadyNotification: true,
            suppressCompletionPush: true,
            dismissTaskCompleted: true,
        };
    }

    private clearPendingSelfTurnDismissal(): void {
        this.pendingSelfTurnDismissal = null;
    }

    private consumePendingSelfTurnDismissal(
        field: 'suppressReadyNotification' | 'suppressCompletionPush' | 'dismissTaskCompleted',
    ): boolean {
        const pending = this.pendingSelfTurnDismissal;
        if (!pending || !pending[field]) {
            return false;
        }
        pending[field] = false;
        if (!pending.suppressReadyNotification && !pending.suppressCompletionPush && !pending.dismissTaskCompleted) {
            this.pendingSelfTurnDismissal = null;
        }
        return true;
    }

    consumeCompletionPushSuppression(): boolean {
        return this.consumePendingSelfTurnDismissal('suppressCompletionPush');
    }

    async setCompletionDismissed(opts?: { unread?: boolean; deferCurrentTurn?: boolean }): Promise<{
        sessionId: string;
        completionDismissedAt: number;
        unread: boolean;
        deferredUntilTurnEnd?: boolean;
    }> {
        if (opts?.unread === true) {
            this.clearPendingSelfTurnDismissal();
        }
        const shouldDeferCurrentTurn = opts?.unread !== true && opts?.deferCurrentTurn === true && this.thinking;
        if (shouldDeferCurrentTurn) {
            this.armPendingSelfTurnDismissal();
        }
        const taskCompleted = this.agentState?.taskCompleted ?? 0;
        const existing = this.metadata?.completionDismissedAt ?? 0;
        const nextDismissedAt = opts?.unread === true
            ? 0
            : Math.max(Date.now(), taskCompleted, existing);
        await this.updateMetadataAsync((current) => ({
            ...current,
            completionDismissedAt: nextDismissedAt,
        }));
        return {
            sessionId: this.sessionId,
            completionDismissedAt: nextDismissedAt,
            unread: isSessionCompletionUnread({
                active: true,
                lifecycleState: this.metadata?.lifecycleState,
                taskCompleted: this.agentState?.taskCompleted,
                completionDismissedAt: nextDismissedAt,
            }),
            ...(shouldDeferCurrentTurn ? { deferredUntilTurnEnd: true } : {}),
        };
    }

    private recordObservedMessageAnchor(anchor: SessionMessageAnchor) {
        if (!this.lastFlushedMessageAnchor || anchor.seq >= this.lastFlushedMessageAnchor.seq) {
            this.lastFlushedMessageAnchor = anchor;
        }
    }

    private async flushOutboxForNoticeAnchor(): Promise<void> {
        this.releaseHeldText(false);
        if (this.pendingOutbox.length === 0) {
            return;
        }
        let timer: NodeJS.Timeout | undefined;
        try {
            await Promise.race([
                this.sendSync.invalidateAndAwait(),
                new Promise<void>((resolve) => {
                    timer = setTimeout(resolve, ApiSessionClient.INBOX_NOTICE_ANCHOR_FLUSH_TIMEOUT_MS);
                    timer.unref?.();
                }),
            ]);
        } catch (error) {
            logger.debug('[NOTIFY] Best-effort outbox flush before inbox notice failed:', error);
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    private pickInitialNoticeAnchor(): SessionMessageAnchor | null {
        const turnText = this.lastFlushedTurnTextAnchor;
        if (turnText && turnText.turnEpoch === this.activeTurnEpoch) {
            const latest = this.lastFlushedMessageAnchor;
            const gap = latest ? latest.seq - turnText.anchor.seq : 0;
            if (gap <= ApiSessionClient.INBOX_NOTICE_RECENT_TEXT_MAX_SEQ_GAP) {
                return turnText.anchor;
            }
        }
        return this.lastFlushedMessageAnchor;
    }

    private finalizePendingTurnNoticeAnchor(): Promise<void> {
        const pending = this.pendingTurnNoticeAnchor;
        if (!pending) return Promise.resolve();
        this.pendingTurnNoticeAnchor = null;
        const candidate = this.lastFlushedTurnTextAnchor;
        if (!candidate || candidate.turnEpoch !== pending.turnEpoch) {
            return Promise.resolve();
        }
        const target = candidate.anchor;
        if (target.seq <= pending.sentAfterSeq) {
            return Promise.resolve();
        }
        if (!this.crossMachinePushClient) {
            this.crossMachinePushClient = new PushNotificationClient(this.token, configuration.serverUrl);
        }
        return this.crossMachinePushClient.updateInboxNoticeAnchor(pending.noticeId, {
            messageId: target.id,
            messageSeq: target.seq,
            messageLocalId: target.localId,
        }).then(() => undefined).catch((error) => {
            logger.debug('[NOTIFY] Best-effort inbox notice anchor upgrade failed:', error);
        });
    }

    /**
     * Send an explicit inbox notice for the user (and optionally bypass session
     * Do Not Disturb to deliver mobile push & desktop system notifications).
     */
    async sendInboxNotice(opts: {
        title?: string;
        message: string;
        urgency?: 'normal' | 'urgent';
        repeatKey?: string;
        push?: boolean;
        messageId?: string;
        messageSeq?: number;
        messageLocalId?: string;
    }): Promise<{
        noticeId: string;
        sessionId: string;
        messageId?: string;
        messageSeq?: number;
        messageLocalId?: string;
        title: string;
        message: string;
        urgency: 'normal' | 'urgent';
        pushSent: boolean;
        createdAt: number;
    }> {
        const message = opts.message.trim();
        if (!message) {
            throw Object.assign(new Error('Notification message must not be empty.'), {
                code: 'invalid_arguments',
            });
        }
        const now = Date.now();
        this.inboxNoticeTimestamps = this.inboxNoticeTimestamps.filter(
            (ts) => now - ts < ApiSessionClient.INBOX_NOTICE_LONG_WINDOW_MS,
        );
        const recentShort = this.inboxNoticeTimestamps.filter(
            (ts) => now - ts < ApiSessionClient.INBOX_NOTICE_SHORT_WINDOW_MS,
        );
        if (recentShort.length >= ApiSessionClient.INBOX_NOTICE_SHORT_LIMIT) {
            const retryAfterSeconds = Math.max(
                1,
                Math.ceil((ApiSessionClient.INBOX_NOTICE_SHORT_WINDOW_MS - (now - recentShort[0])) / 1000),
            );
            throw Object.assign(
                new Error(
                    `Notification rate limit exceeded (${ApiSessionClient.INBOX_NOTICE_SHORT_LIMIT} per 5 minutes for this session). Wait ${retryAfterSeconds}s or consolidate updates before notifying again.`,
                ),
                { code: 'notify_rate_limited', details: { retryAfterSeconds } },
            );
        }
        if (this.inboxNoticeTimestamps.length >= ApiSessionClient.INBOX_NOTICE_LONG_LIMIT) {
            const retryAfterSeconds = Math.max(
                1,
                Math.ceil((ApiSessionClient.INBOX_NOTICE_LONG_WINDOW_MS - (now - this.inboxNoticeTimestamps[0])) / 1000),
            );
            throw Object.assign(
                new Error(
                    `Hourly notification rate limit exceeded (${ApiSessionClient.INBOX_NOTICE_LONG_LIMIT} per hour for this session). Wait ${retryAfterSeconds}s before notifying again.`,
                ),
                { code: 'notify_rate_limited', details: { retryAfterSeconds } },
            );
        }

        if (!this.crossMachinePushClient) {
            this.crossMachinePushClient = new PushNotificationClient(this.token, configuration.serverUrl);
        }
        const sessionName = this.metadata?.name?.trim()
            || this.metadata?.summary?.text?.trim()
            || undefined;

        const explicitAnchor = normalizeInboxNoticeAnchor(opts);
        const hasExplicitAnchor = Object.keys(explicitAnchor).length > 0;

        let messageId = explicitAnchor.messageId;
        let messageSeq = explicitAnchor.messageSeq;
        let messageLocalId = explicitAnchor.messageLocalId;
        let sentAfterSeq = this.lastFlushedMessageAnchor?.seq ?? -1;

        if (!hasExplicitAnchor) {
            // If an earlier auto-anchored notice was sent in this same turn, finalize it before
            // registering the new notice so each notice stays anchored to its own point in the turn.
            void this.finalizePendingTurnNoticeAnchor();
            await this.flushOutboxForNoticeAnchor();
            sentAfterSeq = this.lastFlushedMessageAnchor?.seq ?? -1;
            const initialAnchor = this.pickInitialNoticeAnchor();
            if (initialAnchor) {
                messageId = initialAnchor.id;
                messageSeq = initialAnchor.seq;
                messageLocalId = initialAnchor.localId;
            }
        }

        const result = await this.crossMachinePushClient.sendInboxNotice({
            title: opts.title,
            message,
            urgency: opts.urgency,
            repeatKey: opts.repeatKey,
            push: opts.push,
            sessionId: this.sessionId,
            sessionName,
            messageId,
            messageSeq,
            messageLocalId,
        });
        this.inboxNoticeTimestamps.push(Date.now());

        if (!hasExplicitAnchor && result.noticeId) {
            this.pendingTurnNoticeAnchor = {
                noticeId: result.noticeId,
                turnEpoch: this.activeTurnEpoch,
                sentAfterSeq,
            };
        }

        return {
            noticeId: result.noticeId!,
            sessionId: this.sessionId,
            ...(result.messageId ? { messageId: result.messageId } : {}),
            ...(result.messageSeq !== undefined ? { messageSeq: result.messageSeq } : {}),
            ...(result.messageLocalId ? { messageLocalId: result.messageLocalId } : {}),
            title: result.title,
            message: result.message,
            urgency: result.urgency,
            pushSent: result.pushSent,
            createdAt: result.createdAt,
        };
    }

    getPeerCallChain(): PeerCallChainState | null {
        return this.peerCallChain ? { ...this.peerCallChain, visited: [...this.peerCallChain.visited] } : null;
    }

    private getPeerBusyState(): { busy: boolean; reason: string | null } {
        if (!this.pendingMessageCallback) {
            return { busy: true, reason: 'starting' };
        }
        if (this.thinking) {
            return { busy: true, reason: 'thinking' };
        }
        const pendingPermissions = Object.keys(this.agentState?.requests ?? {}).length;
        if (pendingPermissions > 0) {
            return { busy: true, reason: 'awaiting_user_approval' };
        }
        if (this.scheduledTaskBootstrap && !this.scheduledTaskCompleted) {
            return { busy: true, reason: 'running_scheduled_task' };
        }
        if (this.pendingMessages.length > 0) {
            return { busy: true, reason: 'processing_queued_messages' };
        }
        return { busy: false, reason: null };
    }

    private extractNativeSessionId(meta: Metadata | null | undefined): string | null {
        if (!meta) return null;
        const flavor = meta.flavor?.trim().toLowerCase();
        if (flavor === 'claude' && meta.claudeSessionId) return meta.claudeSessionId;
        if (flavor === 'codex' && meta.codexSessionId) return meta.codexSessionId;
        if ((flavor === 'qoder' || flavor === 'qodercn') && meta.qoderSessionId) return meta.qoderSessionId;
        if (flavor === 'antigravity' && meta.antigravitySessionId) return meta.antigravitySessionId;
        if (flavor === 'deepseek' && meta.deepseekSessionId) return meta.deepseekSessionId;
        return meta.claudeSessionId
            ?? meta.codexSessionId
            ?? meta.qoderSessionId
            ?? meta.antigravitySessionId
            ?? meta.deepseekSessionId
            ?? null;
    }

    private extractCurrentModelMode(meta: Metadata | null | undefined): string | null {
        if (!meta) return null;
        const model = meta.currentModelCode?.trim() || meta.model?.trim();
        if (!model || model === MODEL_MODE_DEFAULT) {
            const explicit = meta.modelMode?.trim();
            return explicit && explicit !== MODEL_MODE_DEFAULT ? explicit : null;
        }
        const effort = meta.currentThoughtLevelCode?.trim()
            || meta.reasoningEffort?.trim()
            || null;
        return buildModelMode(model, effort, this.lastUserContextWindow);
    }

    private async handleSessionPeerInfo(rawParams: unknown) {
        const accountKey = await this.loadOrchestratorKey();
        openPeerPayload(rawParams, accountKey, {
            purpose: 'session-peer-info',
            targetSessionId: this.sessionId,
        });
        if (this.isPeerPrivate()) {
            const privateInfo: PeerSessionInfo = {
                sessionId: this.sessionId,
                peerPrivate: true,
                active: true,
            };
            return sealPeerPayload({ v: 1, purpose: 'session-peer-response', info: privateInfo }, accountKey);
        }
        const busyState = this.getPeerBusyState();
        const subMeta = this.getSubsessionMetadata();
        const info: PeerSessionInfo = {
            sessionId: this.sessionId,
            peerPrivate: false,
            notificationsMuted: this.isNotificationsMuted(),
            title: this.metadata?.summary?.text ?? this.metadata?.name ?? null,
            flavor: this.metadata?.flavor ?? null,
            machineId: this.metadata?.machineId ?? null,
            host: this.metadata?.host ?? null,
            path: this.metadata?.path ?? null,
            active: true,
            busy: busyState.busy,
            busyReason: busyState.reason,
            autoCallDepth: this.peerCallChain?.depth ?? 0,
            maxAutoCallDepth: resolveMaxPeerCallDepth(),
            modelMode: this.extractCurrentModelMode(this.metadata),
            permissionMode: this.lastObservedPermissionMode,
            worktreeBranch: this.metadata?.worktreeBranchName ?? null,
            worktreeBasePath: this.metadata?.worktreeBasePath ?? null,
            lastError: subMeta?.lastError ?? null,
            nativeSessionId: this.extractNativeSessionId(this.metadata),
            qoderBuild: this.metadata?.qoderBuild ?? null,
            taskCompleted: this.agentState?.taskCompleted ?? null,
            completionDismissedAt: this.metadata?.completionDismissedAt ?? null,
            unread: isSessionCompletionUnread({
                active: true,
                lifecycleState: this.metadata?.lifecycleState,
                taskCompleted: this.agentState?.taskCompleted,
                completionDismissedAt: this.metadata?.completionDismissedAt,
            }),
        };
        return sealPeerPayload({ v: 1, purpose: 'session-peer-response', info }, accountKey);
    }

    private getSubsessionMetadata(): SessionSubsessionMetadata | null {
        if (this.metadata?.subsession?.parentSessionId) {
            return this.metadata.subsession;
        }
        if (this.metadata?.startedBy !== 'daemon' && this.metadata?.startedFromDaemon !== true) {
            return null;
        }
        const envCfg = readSubsessionEnv();
        return envCfg ? toInitialSubsessionMetadata(envCfg) : null;
    }

    private isParentCaller(fromSessionId: string | undefined, asParent?: boolean): boolean {
        const subMeta = this.getSubsessionMetadata();
        if (!subMeta || !fromSessionId) return false;
        if (subMeta.parentSessionId === fromSessionId) return true;
        // Same-account sealed peer envelope explicitly marked as parent (e.g. restarted parent successor)
        return Boolean(asParent);
    }

    private nextSubsessionReportDate(): Date {
        const nextMs = Math.max(Date.now(), this.lastSubsessionReportMs + 1);
        this.lastSubsessionReportMs = nextMs;
        return new Date(nextMs);
    }

    private handleSubsessionApprovalStateTransition(
        prevRequestIds: ReadonlySet<string>,
        nextRequests: NonNullable<AgentState['requests']>,
    ): void {
        const subMeta = this.getSubsessionMetadata();
        if (!subMeta || subMeta.autoCallback === false) {
            return;
        }
        const nextRequestIds = Object.keys(nextRequests);
        const newlyAdded = nextRequestIds.filter(
            (requestId) => !prevRequestIds.has(requestId) && !this.notifiedSubsessionApprovalRequestIds.has(requestId),
        );
        if (newlyAdded.length > 0) {
            if (this.notifiedSubsessionApprovalRequestIds.size > 500) {
                this.notifiedSubsessionApprovalRequestIds.clear();
            }
            for (const requestId of newlyAdded) {
                this.notifiedSubsessionApprovalRequestIds.add(requestId);
            }
            const latestId = newlyAdded[newlyAdded.length - 1];
            const latestReq = nextRequests[latestId];
            if (latestReq) {
                this.reportSubsessionAwaitingApproval({
                    requestId: latestId,
                    toolName: latestReq.tool,
                    summary: buildPendingApprovalSummary(latestReq.tool, latestReq.arguments),
                });
            }
            return;
        }
        if (
            prevRequestIds.size > 0
            && nextRequestIds.length === 0
            && this.metadata?.subsession?.status === 'awaiting_approval'
        ) {
            this.updateMetadata((meta) => (
                meta.subsession?.status === 'awaiting_approval'
                    ? {
                        ...meta,
                        subsession: {
                            ...(meta.subsession ?? subMeta),
                            status: 'running',
                        },
                    }
                    : meta
            ));
        }
    }

    private enqueueSubsessionReport(
        status: SubsessionCallbackStatus,
        opts: {
            summary?: string | null;
            errorText?: string;
            pendingApproval?: SubsessionPendingApprovalPayload | null;
            endedAt: Date;
            onlyIfRequestStillPending?: string;
            onDelivered?: (deferred: boolean) => void;
        },
    ): void {
        this.subsessionReportQueue = this.subsessionReportQueue.then(async () => {
            if (opts.onlyIfRequestStillPending && !this.agentState?.requests?.[opts.onlyIfRequestStillPending]) {
                return;
            }
            if (status === 'completed') {
                // Ensure any pending acks of this subsession's own child/orchestrator callbacks
                // have landed on the server before it checks for pending child work.
                await Promise.all([
                    this.subsessionCallbackSync.catch(() => {}),
                    this.callbackSync.catch(() => {}),
                ]);
            }
            try {
                const accountKey = await this.loadOrchestratorKey();
                const sealedSummary = sealSubsessionSummary({
                    title: this.metadata?.summary?.text ?? this.metadata?.name ?? null,
                    summary: opts.summary ?? null,
                    error: opts.errorText ?? null,
                    pendingApproval: opts.pendingApproval ?? null,
                    flavor: this.metadata?.flavor ?? null,
                    machineId: this.metadata?.machineId ?? null,
                    path: this.metadata?.path ?? null,
                    modelMode: this.extractCurrentModelMode(this.metadata),
                    permissionMode: this.lastObservedPermissionMode,
                    worktreeBranchName: this.metadata?.worktreeBranchName ?? null,
                    worktreeBasePath: this.metadata?.worktreeBasePath ?? null,
                    nativeSessionId: this.extractNativeSessionId(this.metadata),
                    qoderBuild: this.metadata?.qoderBuild ?? null,
                }, accountKey);

                let deferred = false;
                await reportWithRetry(`subsession outcome (${status}) for ${this.sessionId}`, () => axios.post(
                    `${configuration.serverUrl}/v1/subsessions/${encodeURIComponent(this.sessionId)}/report`,
                    {
                        status,
                        sealedSummary,
                        endedAt: opts.endedAt.toISOString(),
                    },
                    {
                        headers: {
                            Authorization: `Bearer ${this.token}`,
                            'Content-Type': 'application/json',
                        },
                        timeout: 30_000,
                    },
                ).then((res) => {
                    deferred = res?.data?.data?.deferred === true;
                }), Date.now() + 2 * 60_000);
                if (deferred) {
                    logger.debug(`[SUBSESSION] Deferred completed outcome for ${this.sessionId} while child work is still pending`);
                }
                opts.onDelivered?.(deferred);
            } catch (error) {
                logger.debug(`[SUBSESSION] Failed to report outcome (${status}) for ${this.sessionId}:`, error);
            }
        });
    }

    private reportSubsessionAwaitingApproval(pendingApproval: SubsessionPendingApprovalPayload): void {
        const subMeta = this.getSubsessionMetadata();
        if (!subMeta || subMeta.autoCallback === false) {
            return;
        }
        const endedAt = this.nextSubsessionReportDate();

        this.updateMetadata((meta) => ({
            ...meta,
            subsession: {
                ...(meta.subsession ?? subMeta),
                status: 'awaiting_approval',
            },
        }));

        this.enqueueSubsessionReport('awaiting_approval', {
            pendingApproval,
            endedAt,
            onlyIfRequestStillPending: pendingApproval.requestId,
        });
    }

    private reportSubsessionOutcome(status: SubsessionCallbackStatus, errorText?: string): void {
        const subMeta = this.getSubsessionMetadata();
        if (!subMeta || subMeta.autoCallback === false) {
            this.subsessionTurnActive = false;
            return;
        }
        if (status === 'completed' && !this.subsessionTurnActive) {
            return;
        }
        this.subsessionTurnActive = false;
        const summary = this.subsessionLastText.trim() || null;
        const endedAt = this.nextSubsessionReportDate();

        const persistOutcomeMetadata = () => {
            this.updateMetadata((meta) => ({
                ...meta,
                subsession: {
                    ...(meta.subsession ?? subMeta),
                    status,
                    lastEndedAt: endedAt.getTime(),
                    ...(errorText ? { lastError: errorText.slice(0, 1000) } : {}),
                },
            }));
        };

        if (status !== 'completed') {
            persistOutcomeMetadata();
        }

        this.enqueueSubsessionReport(status, {
            summary,
            errorText,
            endedAt,
            onDelivered: status === 'completed'
                ? (deferred) => {
                    if (!deferred) {
                        persistOutcomeMetadata();
                    }
                }
                : undefined,
        });
    }

    private pullSubsessionCallbacks(): void {
        this.subsessionCallbackSync = this.subsessionCallbackSync.then(async () => {
            const response = await axios.post(
                `${configuration.serverUrl}/v1/sessions/${encodeURIComponent(this.sessionId)}/subsession-callbacks`,
                { predecessorSessionId: process.env.HAPPY_FORKED_FROM_SESSION_ID?.trim() || undefined },
                {
                    headers: {
                        Authorization: `Bearer ${this.token}`,
                        'Content-Type': 'application/json',
                    },
                    timeout: 30_000,
                },
            );
            const callbacks: SubsessionCallbackItem[] = Array.isArray(response.data?.data?.callbacks)
                ? response.data.data.callbacks
                : [];
            const due = callbacks.filter((cb) => !this.thinking
                && !(Date.parse(cb.endedAt) <= Date.parse(this.handedSubsessionCallbacks.get(cb.subsessionId) ?? '')));
            if (due.length === 0) return;

            const accountKey = await this.loadOrchestratorKey();
            const callbackCacheUpserts: PeerDirectoryEntry[] = [];
            for (const cb of due) {
                const opened = openSubsessionSummary(cb.sealedSummary, accountKey);
                if (opened) {
                    callbackCacheUpserts.push({
                        sessionId: cb.subsessionId,
                        title: opened.title ?? null,
                        flavor: opened.flavor ?? null,
                        machineId: opened.machineId ?? null,
                        host: null,
                        path: opened.path ?? null,
                        updatedAt: Date.parse(cb.endedAt) || Date.now(),
                        modelMode: opened.modelMode ?? null,
                        permissionMode: opened.permissionMode ?? null,
                        worktreeBranch: opened.worktreeBranchName ?? null,
                        worktreeBasePath: opened.worktreeBasePath ?? null,
                        lastSummary: opened.summary ?? null,
                        lastError: opened.error ?? null,
                        nativeSessionId: opened.nativeSessionId ?? null,
                        qoderBuild: opened.qoderBuild ?? null,
                    });
                }
                const text = formatSubsessionCallbackPrompt(cb, opened);
                const subsessionTitle = opened?.title?.trim() || null;
                const displaySummary = cb.status === 'awaiting_approval'
                    ? (opened?.pendingApproval?.toolName
                        ? `Awaiting approval for ${opened.pendingApproval.toolName}${opened.pendingApproval.summary ? `: ${opened.pendingApproval.summary}` : ''}`
                        : `Subsession "${subsessionTitle ?? cb.subsessionId}" is awaiting user approval.`)
                    : opened?.error
                        ? `Error: ${opened.error}`
                        : opened?.summary || `Subsession "${subsessionTitle ?? cb.subsessionId}" ${cb.status}.`;
                const bp = cb.batchProgress;
                const message: UserMessage = {
                    role: 'user',
                    content: { type: 'text', text },
                    localKey: `subsession-cb-${cb.subsessionId}-${Date.parse(cb.endedAt) || Date.now()}`,
                    meta: {
                        sentFrom: 'cli',
                        displayText: displaySummary,
                        subsessionCallback: {
                            subsessionId: cb.subsessionId,
                            subsessionTitle,
                            status: cb.status,
                            ...(cb.batchId ? { batchId: cb.batchId } : {}),
                            ...(bp ? {
                                batchCompleted: bp.completed + bp.failed + bp.stopped,
                                batchTotal: bp.total,
                            } : {}),
                        },
                    },
                };
                const hooks: MessageQueueItemHooks = {
                    taken: () => void this.ackSubsessionCallbacks([{ subsessionId: cb.subsessionId, knownAt: cb.endedAt }]),
                    dropped: () => {
                        this.handedSubsessionCallbacks.delete(cb.subsessionId);
                        this.pullSubsessionCallbacks();
                    },
                };
                this.handedSubsessionCallbacks.set(cb.subsessionId, cb.endedAt);
                logger.debug(`[SUBSESSION] Handing parent agent callback for subsession ${cb.subsessionId} (${cb.status})`);
                if (this.pendingMessageCallback) {
                    this.pendingMessageCallback(message, hooks);
                } else {
                    this.pendingMessages.push({ message, hooks });
                }
            }
            if (callbackCacheUpserts.length > 0) {
                updatePeerDirectoryCache(accountKey, { upsert: callbackCacheUpserts });
            }
        }).catch((error) => logger.debug('[SUBSESSION] Pulling subsession callbacks failed:', error));
    }

    private ackSubsessionCallbacks(callbacks: Array<{ subsessionId: string; knownAt: string }>): Promise<void> {
        for (const { subsessionId, knownAt } of callbacks) {
            const known = this.handedSubsessionCallbacks.get(subsessionId) ?? knownAt;
            this.handedSubsessionCallbacks.set(
                subsessionId,
                Date.parse(known) > Date.parse(knownAt) ? known : knownAt,
            );
        }
        this.subsessionCallbackSync = this.subsessionCallbackSync.then(async () => {
            await axios.post(
                `${configuration.serverUrl}/v1/sessions/${encodeURIComponent(this.sessionId)}/subsession-callbacks/ack`,
                { callbacks },
                {
                    headers: {
                        Authorization: `Bearer ${this.token}`,
                        'Content-Type': 'application/json',
                    },
                    timeout: 30_000,
                },
            );
            const settled = callbacks.filter(
                ({ subsessionId, knownAt }) =>
                    Date.parse(this.handedSubsessionCallbacks.get(subsessionId) ?? knownAt) <= Date.parse(knownAt),
            );
            for (const { subsessionId } of settled) {
                this.handedSubsessionCallbacks.delete(subsessionId);
            }
        }).catch((error) => logger.debug('[SUBSESSION] Acking subsession callbacks failed:', error));
        return this.subsessionCallbackSync;
    }

    private async handleSessionPeerControl(rawParams: unknown) {
        const accountKey = await this.loadOrchestratorKey();
        const req = openPeerPayload<{
            fromSessionId: string;
            asParent?: boolean;
            predecessorSessionId?: string;
            action: 'stop' | 'archive' | 'mute' | 'mark-read' | 'permission-decision' | 'permission-mode';
            muted?: boolean;
            unread?: boolean;
            scope?: 'subsession' | 'session';
            decision?: 'approved' | 'denied';
            requestId?: string;
            reason?: string;
            mode?: string;
        }>(rawParams, accountKey, {
            purpose: 'session-peer-control',
            targetSessionId: this.sessionId,
        });

        const replyOk = (fields: Record<string, unknown>) => sealPeerPayload({
            v: 1,
            purpose: 'session-peer-response',
            ok: true,
            sessionId: this.sessionId,
            ...fields,
        }, accountKey);
        const replyError = (code: string, error: string) => sealPeerPayload({
            v: 1,
            purpose: 'session-peer-response',
            ok: false,
            code,
            error,
        }, accountKey);

        const isParent = this.isParentCaller(req.fromSessionId, req.asParent);

        if (req.action === 'mute') {
            if (!isParent && this.isPeerPrivate()) {
                return sealPeerPayload({
                    v: 1,
                    purpose: 'session-peer-response',
                    ok: false,
                    code: 'session_private',
                    error: 'Target session is marked private and cannot be modified by other sessions.',
                }, accountKey);
            }
            if (typeof req.muted !== 'boolean') {
                return sealPeerPayload({
                    v: 1,
                    purpose: 'session-peer-response',
                    ok: false,
                    code: 'invalid_arguments',
                    error: 'Missing boolean "muted" value for mute action.',
                }, accountKey);
            }
            const notificationsMuted = await this.setNotificationsMuted(req.muted);
            return sealPeerPayload({
                v: 1,
                purpose: 'session-peer-response',
                ok: true,
                sessionId: this.sessionId,
                action: 'mute',
                notificationsMuted,
            }, accountKey);
        }

        if (req.action === 'mark-read') {
            if (!isParent && this.isPeerPrivate()) {
                return sealPeerPayload({
                    v: 1,
                    purpose: 'session-peer-response',
                    ok: false,
                    code: 'session_private',
                    error: 'Target session is marked private and cannot be modified by other sessions.',
                }, accountKey);
            }
            const dismissed = await this.setCompletionDismissed({ unread: req.unread === true });
            return sealPeerPayload({
                v: 1,
                purpose: 'session-peer-response',
                ok: true,
                sessionId: this.sessionId,
                action: 'mark-read',
                completionDismissedAt: dismissed.completionDismissedAt,
                unread: dismissed.unread,
            }, accountKey);
        }

        const subMeta = this.getSubsessionMetadata();
        const isSessionScope = req.scope === 'session';
        if (!isSessionScope && !subMeta) {
            return sealPeerPayload({
                v: 1,
                purpose: 'session-peer-response',
                ok: false,
                code: 'not_a_subsession',
                error: 'Target session is not a subsession and cannot be controlled via subsession commands.',
            }, accountKey);
        }
        if (isSessionScope && !isParent && this.isPeerPrivate()) {
            return sealPeerPayload({
                v: 1,
                purpose: 'session-peer-response',
                ok: false,
                code: 'session_private',
                error: 'Target session is marked private and cannot be controlled by other sessions.',
            }, accountKey);
        }

        const isDirectParent = Boolean(
            subMeta && (
                subMeta.parentSessionId === req.fromSessionId
                || (typeof req.predecessorSessionId === 'string' && req.predecessorSessionId.trim() === subMeta.parentSessionId)
            ),
        );

        if (req.action === 'permission-decision') {
            if (!isDirectParent) {
                return replyError('forbidden', 'Only the direct parent session can approve or deny subsession permission requests.');
            }
            if (req.decision !== 'approved' && req.decision !== 'denied') {
                return replyError('invalid_arguments', 'Expected decision to be "approved" or "denied".');
            }
            const requests = this.agentState?.requests ?? {};
            const pendingEntries = Object.entries(requests);
            let targetRequestId: string | undefined;
            let targetRequest: { tool: string; arguments: any; createdAt?: number } | undefined;

            if (typeof req.requestId === 'string' && req.requestId.trim()) {
                const requestedId = req.requestId.trim();
                if (!requests[requestedId]) {
                    return replyError('request_not_found', `Pending permission request "${requestedId}" was not found (it may already be resolved).`);
                }
                targetRequestId = requestedId;
                targetRequest = requests[requestedId];
            } else if (pendingEntries.length === 0) {
                return replyError('no_pending_request', 'Subsession has no pending permission requests.');
            } else if (pendingEntries.length > 1) {
                const summaryList = pendingEntries.map(([id, item]) => `${id} (${item.tool})`).join(', ');
                return replyError('ambiguous_pending_requests', `Subsession has multiple pending permission requests (${summaryList}); specify --request-id.`);
            } else {
                [targetRequestId, targetRequest] = pendingEntries[0];
            }

            if (targetRequest.tool === CROSS_MACHINE_AUTH_TOOL_NAME) {
                return replyError('forbidden_cross_machine_approval', 'Cross-machine authorization requests must be approved directly by the user.');
            }
            if (NON_AUTO_APPROVABLE_PERMISSION_TOOLS.has(targetRequest.tool)) {
                return replyError(
                    'interactive_request_requires_user',
                    `Interactive tool "${targetRequest.tool}" requires direct user input and cannot be approved via parent control.`,
                );
            }
            if (!this.rpcHandlerManager.hasHandler('permission')) {
                return replyError('permission_handler_unavailable', 'Subsession does not have an active permission RPC handler.');
            }

            const approved = req.decision === 'approved';
            await this.rpcHandlerManager.invokeLocal('permission', {
                id: targetRequestId,
                approved,
                decision: approved ? 'approved' : 'denied',
                ...(typeof req.reason === 'string' && req.reason.trim() ? { reason: req.reason.trim() } : {}),
            });

            return replyOk({
                action: 'permission-decision',
                requestId: targetRequestId,
                tool: targetRequest.tool,
                decision: req.decision,
            });
        }

        if (req.action === 'permission-mode') {
            if (!isDirectParent) {
                return replyError('forbidden', 'Only the direct parent session can change a subsession permission mode.');
            }
            let parsedTier: 'default' | 'yolo' | undefined;
            try {
                parsedTier = parseSubsessionPermissionModeOption(req.mode);
            } catch (error: any) {
                return replyError('invalid_permission_mode', error instanceof Error ? error.message : 'Invalid subsession permission mode.');
            }
            if (!parsedTier) {
                return replyError('invalid_permission_mode', 'Missing permission mode; expected "default" or "yolo".');
            }
            if (!this.rpcHandlerManager.hasHandler('permission-mode-changed')) {
                return replyError('permission_mode_unsupported', 'Subsession does not support live permission mode switching.');
            }

            const resolvedMode = resolveSubsessionPermissionModeForAgent(
                parsedTier,
                this.metadata?.flavor ?? 'claude',
            );
            const accepted = await this.rpcHandlerManager.invokeLocal('permission-mode-changed', { mode: resolvedMode });
            if (accepted === false) {
                return replyError('permission_mode_refused', `Subsession refused permission mode "${resolvedMode}".`);
            }
            this.lastObservedPermissionMode = resolvedMode;
            this.updateMetadata((meta) => ({
                ...meta,
                permissionMode: resolvedMode,
            }));

            return replyOk({
                action: 'permission-mode',
                permissionMode: resolvedMode,
            });
        }

        if (req.action === 'stop') {
            if (this.thinking) {
                await this.rpcHandlerManager.invokeLocal('abort').catch(() => {});
            }
            if (subMeta) {
                this.reportSubsessionOutcome('stopped');
            }
            return sealPeerPayload({
                v: 1,
                purpose: 'session-peer-response',
                ok: true,
                sessionId: this.sessionId,
                action: 'stop',
                status: 'stopped',
            }, accountKey);
        }

        if (req.action === 'archive') {
            // Suppress any in-flight or close()-time 'stopped' outcome report so it cannot race
            // and overwrite the server's subsessionStatus='archived' back to 'stopped'.
            if (subMeta) {
                this.subsessionTurnActive = false;
            }
            if (this.thinking) {
                await this.rpcHandlerManager.invokeLocal('abort').catch(() => {});
            }
            // Delay process shutdown slightly so the RPC reply reaches the caller cleanly
            setTimeout(() => {
                void (async () => {
                    const killed = await this.rpcHandlerManager.invokeLocal('killSession').catch(() => false);
                    if (!killed) {
                        await stopDaemonSession(this.sessionId).catch(() => {});
                    }
                })();
            }, 150).unref();
            return sealPeerPayload({
                v: 1,
                purpose: 'session-peer-response',
                ok: true,
                sessionId: this.sessionId,
                action: 'archive',
                status: 'archived',
            }, accountKey);
        }

        return sealPeerPayload({
            v: 1,
            purpose: 'session-peer-response',
            ok: false,
            code: 'invalid_action',
            error: `Unsupported control action: ${String(req.action)}`,
        }, accountKey);
    }

    private resolveOfflineSessionCipher(sessionId: string): { key: Uint8Array; variant: 'legacy' | 'dataKey' } | null {
        if (this.encryptionVariant === 'legacy') {
            return { key: this.encryptionKey, variant: 'legacy' };
        }
        try {
            const snapshot = readPersistentResumeSnapshot(sessionId) ?? readHibernatedSessionSnapshot(sessionId);
            if (snapshot?.encryptionKeyBase64) {
                return { key: decodeBase64(snapshot.encryptionKeyBase64), variant: 'dataKey' };
            }
        } catch {
            // Ignore unreadable local resume snapshot files
        }
        return null;
    }

    private tryDecryptSessionBlob<T>(sessionId: string, raw: string | null | undefined): T | null {
        if (typeof raw !== 'string' || !raw) {
            return null;
        }
        const cipher = this.resolveOfflineSessionCipher(sessionId);
        if (!cipher) {
            return null;
        }
        try {
            const dec = decrypt(cipher.key, cipher.variant, decodeBase64(raw));
            return dec && typeof dec === 'object' ? (dec as T) : null;
        } catch {
            return null;
        }
    }

    private tryDecryptLegacyMetadata(raw: string | undefined): Metadata | null {
        if (this.encryptionVariant !== 'legacy' || typeof raw !== 'string' || !raw) {
            return null;
        }
        try {
            const dec = decrypt(this.encryptionKey, 'legacy', decodeBase64(raw));
            return dec && typeof dec === 'object' ? (dec as Metadata) : null;
        } catch {
            return null;
        }
    }

    private validatePeerReadRange(opts: { afterSeq?: number; beforeSeq?: number; seq?: number }): void {
        if (opts.afterSeq !== undefined && opts.beforeSeq !== undefined) {
            const err = new Error('Cannot specify both afterSeq and beforeSeq.');
            (err as any).code = 'invalid_arguments';
            throw err;
        }
        if (opts.seq !== undefined && (opts.afterSeq !== undefined || opts.beforeSeq !== undefined)) {
            const err = new Error('Cannot combine seq with afterSeq or beforeSeq.');
            (err as any).code = 'invalid_arguments';
            throw err;
        }
    }

    private async fetchReadableSessionMessages(
        sessionId: string,
        opts: {
            limit?: number;
            afterSeq?: number;
            beforeSeq?: number;
            seq?: number;
            charOffset?: number;
            maxChars?: number;
            variant: 'legacy' | 'dataKey';
        },
    ): Promise<{
        messages: PeerReadableMessage[];
        hasMore: boolean;
        oldestSeq: number | null;
        newestSeq: number | null;
        totalReturnedChars: number;
    }> {
        this.validatePeerReadRange(opts);

        if (typeof opts.seq === 'number') {
            const targetSeq = Math.floor(opts.seq);
            if (targetSeq < 1) {
                return {
                    messages: [],
                    hasMore: false,
                    oldestSeq: null,
                    newestSeq: null,
                    totalReturnedChars: 0,
                };
            }
            const response = await axios.get(
                `${configuration.serverUrl}/v3/sessions/${encodeURIComponent(sessionId)}/messages`,
                {
                    headers: { Authorization: `Bearer ${this.token}` },
                    params: {
                        after_seq: targetSeq - 1,
                        limit: 1,
                        kind: 'text',
                    },
                    timeout: 15_000,
                },
            );
            const rawMessages: Array<{ seq: number; createdAt: number; content?: { t?: string; c?: string } }> =
                Array.isArray(response.data?.messages) ? response.data.messages : [];
            const extracted: PeerReadableMessage[] = [];
            for (const msg of rawMessages) {
                if (msg.seq !== targetSeq || !msg?.content?.c) continue;
                try {
                    const decrypted = decrypt(this.encryptionKey, opts.variant, decodeBase64(msg.content.c));
                    const readable = extractReadablePeerMessage(decrypted, {
                        seq: msg.seq,
                        createdAt: msg.createdAt,
                    }, { maxChars: null });
                    if (readable) extracted.push(readable);
                } catch {
                    // Skip undecryptable or malformed frames
                }
            }
            const budgeted = applyPeerReadBudget(extracted, {
                maxTotalChars: opts.maxChars,
                charOffset: opts.charOffset,
                priority: 'newest',
            });
            return {
                messages: budgeted.messages,
                hasMore: false,
                oldestSeq: budgeted.oldestSeq,
                newestSeq: budgeted.newestSeq,
                totalReturnedChars: budgeted.totalReturnedChars,
            };
        }

        const limit = Math.min(100, Math.max(1, typeof opts.limit === 'number' ? Math.floor(opts.limit) : 20));
        const isForward = typeof opts.afterSeq === 'number' && opts.afterSeq >= 0;
        const params: Record<string, string | number> = {
            limit: Math.min(300, limit * 3),
            kind: 'text',
        };
        if (isForward) {
            params.after_seq = Math.floor(opts.afterSeq!);
        } else if (typeof opts.beforeSeq === 'number' && opts.beforeSeq >= 1) {
            params.before_seq = Math.floor(opts.beforeSeq);
        }

        const response = await axios.get(
            `${configuration.serverUrl}/v3/sessions/${encodeURIComponent(sessionId)}/messages`,
            {
                headers: { Authorization: `Bearer ${this.token}` },
                params,
                timeout: 15_000,
            },
        );
        const rawMessages: Array<{ seq: number; createdAt: number; content?: { t?: string; c?: string } }> =
            Array.isArray(response.data?.messages) ? response.data.messages : [];
        // Server returns ascending when after_seq is set, and descending otherwise; normalize to chronological order.
        const ordered = isForward ? rawMessages : [...rawMessages].reverse();
        const extracted: PeerReadableMessage[] = [];
        for (const msg of ordered) {
            if (!msg?.content?.c) continue;
            try {
                const decrypted = decrypt(this.encryptionKey, opts.variant, decodeBase64(msg.content.c));
                const readable = extractReadablePeerMessage(decrypted, {
                    seq: msg.seq,
                    createdAt: msg.createdAt,
                }, { maxChars: null });
                if (readable) extracted.push(readable);
            } catch {
                // Skip undecryptable or malformed frames
            }
        }
        // Forward pagination (afterSeq) keeps the earliest `limit` messages so nothing is skipped;
        // latest/backward reads keep the most recent `limit` messages in the window.
        const pageByLimit = isForward ? extracted.slice(0, limit) : extracted.slice(-limit);
        const droppedByLimit = extracted.length > pageByLimit.length;
        const budgeted = applyPeerReadBudget(pageByLimit, {
            maxTotalChars: opts.maxChars,
            charOffset: opts.charOffset,
            priority: isForward ? 'oldest' : 'newest',
        });
        return {
            messages: budgeted.messages,
            hasMore: Boolean(response.data?.hasMore) || droppedByLimit || budgeted.omittedByBudget,
            oldestSeq: budgeted.oldestSeq,
            newestSeq: budgeted.newestSeq,
            totalReturnedChars: budgeted.totalReturnedChars,
        };
    }

    private resolveSubsessionSnapshot(params: {
        sessionId: string;
        peerInfo?: PeerSessionInfo | null;
        sealedSummary?: string | null;
        rawMetadata?: string;
        accountKey: Uint8Array;
        cachedDirectory?: Record<string, PeerDirectoryEntry>;
        localMachineId?: string | null;
        localHost?: string | null;
    }) {
        const { sessionId, peerInfo = null, accountKey } = params;
        const openedSummary = openSubsessionSummary(params.sealedSummary, accountKey);
        const fallbackMeta = !peerInfo ? this.tryDecryptLegacyMetadata(params.rawMetadata) : null;
        const cached = (params.cachedDirectory ?? (!peerInfo ? readPeerDirectoryCache(accountKey) : undefined))?.[sessionId] ?? null;
        let localBinding: ReturnType<typeof readSessionBinding> = null;
        if (!peerInfo) {
            try {
                localBinding = readSessionBinding(sessionId);
            } catch {
                localBinding = null;
            }
        }
        const localMachineId = params.localMachineId !== undefined ? params.localMachineId : (this.metadata?.machineId ?? null);
        const localHost = params.localHost !== undefined ? params.localHost : (this.metadata?.host ?? hostname());

        const rawSummary = openedSummary?.summary?.trim() || cached?.lastSummary?.trim() || null;
        return {
            openedSummary,
            cached,
            title: peerInfo?.title ?? openedSummary?.title ?? fallbackMeta?.summary?.text ?? fallbackMeta?.name ?? cached?.title ?? null,
            flavor: peerInfo?.flavor ?? openedSummary?.flavor ?? fallbackMeta?.flavor ?? cached?.flavor ?? localBinding?.provider ?? null,
            machineId: peerInfo?.machineId ?? openedSummary?.machineId ?? fallbackMeta?.machineId ?? cached?.machineId ?? (localBinding ? localMachineId : null),
            host: peerInfo?.host ?? fallbackMeta?.host ?? cached?.host ?? (localBinding ? localHost : null),
            path: peerInfo?.path ?? openedSummary?.path ?? fallbackMeta?.path ?? cached?.path ?? localBinding?.cwd ?? null,
            modelMode: peerInfo?.modelMode ?? openedSummary?.modelMode ?? this.extractCurrentModelMode(fallbackMeta) ?? cached?.modelMode ?? null,
            permissionMode: peerInfo?.permissionMode ?? openedSummary?.permissionMode ?? cached?.permissionMode ?? null,
            worktreeBranch: peerInfo?.worktreeBranch ?? openedSummary?.worktreeBranchName ?? fallbackMeta?.worktreeBranchName ?? cached?.worktreeBranch ?? null,
            worktreeBasePath: peerInfo?.worktreeBasePath ?? openedSummary?.worktreeBasePath ?? fallbackMeta?.worktreeBasePath ?? cached?.worktreeBasePath ?? null,
            lastSummary: rawSummary,
            lastError: peerInfo?.lastError ?? openedSummary?.error ?? fallbackMeta?.subsession?.lastError ?? cached?.lastError ?? null,
            nativeSessionId: peerInfo?.nativeSessionId ?? openedSummary?.nativeSessionId ?? this.extractNativeSessionId(fallbackMeta) ?? cached?.nativeSessionId ?? pickLatestNativeSessionId(localBinding) ?? null,
            qoderBuild: peerInfo?.qoderBuild ?? openedSummary?.qoderBuild ?? fallbackMeta?.qoderBuild ?? cached?.qoderBuild ?? null,
        };
    }

    private async handleSessionPeerRead(rawParams: unknown) {
        const accountKey = await this.loadOrchestratorKey();
        const req = openPeerPayload<{
            fromSessionId?: string;
            asParent?: boolean;
            limit?: number;
            afterSeq?: number;
            beforeSeq?: number;
            seq?: number;
            charOffset?: number;
            maxChars?: number;
        }>(rawParams, accountKey, {
            purpose: 'session-peer-read',
            targetSessionId: this.sessionId,
        });
        const isParent = this.isParentCaller(req.fromSessionId, req.asParent);
        if (!isParent && this.isPeerPrivate()) {
            return sealPeerPayload({
                v: 1,
                purpose: 'session-peer-response',
                ok: false,
                code: 'session_private',
                error: 'Target session is marked private and cannot be read by other sessions.',
            }, accountKey);
        }

        try {
            this.validatePeerReadRange(req);
        } catch (error) {
            return sealPeerPayload({
                v: 1,
                purpose: 'session-peer-response',
                ok: false,
                code: 'invalid_arguments',
                error: error instanceof Error ? error.message : String(error),
            }, accountKey);
        }

        const {
            messages: trimmed,
            hasMore,
            oldestSeq,
            newestSeq,
            totalReturnedChars,
        } = await this.fetchReadableSessionMessages(this.sessionId, {
            limit: req.limit,
            afterSeq: req.afterSeq,
            beforeSeq: req.beforeSeq,
            seq: req.seq,
            charOffset: req.charOffset,
            maxChars: req.maxChars,
            variant: this.encryptionVariant,
        });
        const busyState = this.getPeerBusyState();
        const subMeta = this.getSubsessionMetadata();
        const result: PeerReadResult = {
            ok: true,
            sessionId: this.sessionId,
            title: this.metadata?.summary?.text ?? this.metadata?.name ?? null,
            status: subMeta?.status ?? (busyState.busy ? 'running' : 'idle'),
            busy: busyState.busy,
            busyReason: busyState.reason,
            messages: trimmed,
            hasMore,
            oldestSeq,
            newestSeq,
            totalReturnedChars,
        };
        return sealPeerPayload({ v: 1, purpose: 'session-peer-response', ...result }, accountKey);
    }

    private async handleSessionPeerSend(rawParams: unknown) {
        const accountKey = await this.loadOrchestratorKey();
        const req = openPeerPayload<{
            fromSessionId: string;
            fromTitle?: string | null;
            fromMachineId?: string | null;
            asParent?: boolean;
            message: string;
            modelMode?: string;
            permissionMode?: string;
            chainId: string;
            depth: number;
            visited: string[];
        }>(rawParams, accountKey, {
            purpose: 'session-peer-send',
            targetSessionId: this.sessionId,
        });

        const isParent = this.isParentCaller(req.fromSessionId, req.asParent);
        const maxDepth = resolveMaxPeerCallDepth();

        if (req.fromSessionId === this.sessionId) {
            const refused: PeerSendResult = {
                ok: false,
                accepted: false,
                sessionId: this.sessionId,
                code: 'self_call_not_allowed',
                reason: 'A session cannot send cross-session messages to itself.',
            };
            return sealPeerPayload({ v: 1, purpose: 'session-peer-response', ...refused }, accountKey);
        }

        if (!isParent && this.isPeerPrivate()) {
            const refused: PeerSendResult = {
                ok: false,
                accepted: false,
                sessionId: this.sessionId,
                code: 'session_private',
                reason: 'Target session is marked private and refuses cross-session messages.',
            };
            return sealPeerPayload({ v: 1, purpose: 'session-peer-response', ...refused }, accountKey);
        }

        const busyState = this.getPeerBusyState();
        if (busyState.busy) {
            const refused: PeerSendResult = {
                ok: false,
                accepted: false,
                sessionId: this.sessionId,
                code: 'session_busy',
                reason: `Target session is currently busy (${busyState.reason}) and cannot accept cross-session calls right now.`,
            };
            return sealPeerPayload({ v: 1, purpose: 'session-peer-response', ...refused }, accountKey);
        }

        const incomingDepth = typeof req.depth === 'number' && Number.isFinite(req.depth) ? req.depth : 1;
        if (!isParent && incomingDepth > maxDepth) {
            const refused: PeerSendResult = {
                ok: false,
                accepted: false,
                sessionId: this.sessionId,
                code: 'peer_call_limit_reached',
                reason: `Autonomous cross-session call limit (${maxDepth}) reached without human intervention.`,
                depth: incomingDepth,
                maxDepth,
            };
            return sealPeerPayload({ v: 1, purpose: 'session-peer-response', ...refused }, accountKey);
        }

        if (!isParent) {
            this.peerCallChain = {
                chainId: req.chainId,
                depth: incomingDepth,
                visited: Array.isArray(req.visited) ? req.visited.slice(-20) : [req.fromSessionId, this.sessionId],
                updatedAt: Date.now(),
            };
        } else {
            // Prepare fresh turn tracking for automatic completion callback to parent
            this.subsessionLastText = '';
            this.subsessionTurnActive = true;
            this.updateMetadata((meta) => (meta.subsession ? {
                ...meta,
                subsession: {
                    ...meta.subsession,
                    status: 'running',
                },
            } : meta));
            this.maybeSetInitialTitleFromUserText(req.message);
        }

        const formattedText = isParent
            ? req.message.trim()
            : formatIncomingPeerMessage({
                fromSessionId: req.fromSessionId,
                fromTitle: req.fromTitle,
                fromMachineId: req.fromMachineId,
                message: req.message,
                depth: incomingDepth,
                maxDepth,
            });

        const requestedModelMode = typeof req.modelMode === 'string' && req.modelMode.trim()
            ? req.modelMode.trim()
            : undefined;
        const modelOverride = requestedModelMode
            ? resolveModelSelectionForFlavor(this.metadata?.flavor, requestedModelMode)
            : null;
        let permissionMode: PermissionMode | undefined;
        if (req.permissionMode !== undefined) {
            try {
                // Parent subsession calls pass the unified "yolo" shorthand; map it to this agent's highest mode.
                const normalizedRequested = isParent && req.permissionMode.trim() === 'yolo'
                    ? resolveDefaultSubsessionPermissionMode(this.metadata?.flavor)
                    : req.permissionMode;
                permissionMode = validatePermissionModeForAgent(this.metadata?.flavor, normalizedRequested);
            } catch (error: any) {
                return sealPeerPayload({
                    v: 1,
                    purpose: 'session-peer-response',
                    ok: false,
                    code: error?.code || 'invalid_permission_mode',
                    error: error instanceof Error ? error.message : String(error),
                }, accountKey);
            }
        }
        if (permissionMode) {
            this.lastObservedPermissionMode = permissionMode;
        }
        if (requestedModelMode) {
            this.lastObservedModelMode = requestedModelMode;
        }
        const needPermissionMeta = Boolean(permissionMode && this.metadata?.permissionMode !== permissionMode);
        const needModelMeta = Boolean(requestedModelMode && this.metadata?.modelMode !== requestedModelMode);
        if (needPermissionMeta || needModelMeta) {
            this.updateMetadata((meta) => {
                const nextPermission = needPermissionMeta ? permissionMode : meta.permissionMode;
                const nextModelMode = needModelMeta ? requestedModelMode : meta.modelMode;
                if (meta.permissionMode === nextPermission && meta.modelMode === nextModelMode) {
                    return meta;
                }
                return {
                    ...meta,
                    ...(nextPermission !== undefined ? { permissionMode: nextPermission } : {}),
                    ...(nextModelMode !== undefined ? { modelMode: nextModelMode } : {}),
                };
            });
        }

        const userMessage: UserMessage = {
            role: 'user',
            content: {
                type: 'text',
                text: formattedText,
            },
            localKey: `peer-${req.chainId}-${incomingDepth}-${randomUUID()}`,
            meta: {
                sentFrom: 'cli',
                displayText: req.message.trim(),
                ...(permissionMode ? { permissionMode } : {}),
                ...(modelOverride ? {
                    model: modelOverride.model,
                    reasoningEffort: modelOverride.reasoningEffort,
                    ...(modelOverride.contextWindow !== undefined ? { contextWindow: modelOverride.contextWindow } : {}),
                } : {}),
                peerSource: {
                    sessionId: req.fromSessionId,
                    title: req.fromTitle ?? null,
                    machineId: req.fromMachineId ?? null,
                    depth: incomingDepth,
                    maxDepth,
                },
            },
        };
        this.enqueueMessage(userMessage);
        this.pendingMessageCallback!(userMessage);

        const accepted: PeerSendResult = {
            ok: true,
            accepted: true,
            sessionId: this.sessionId,
            chainId: req.chainId,
            depth: incomingDepth,
            maxDepth,
        };
        return sealPeerPayload({ v: 1, purpose: 'session-peer-response', ...accepted }, accountKey);
    }

    async peerListSessions(opts?: {
        activeOnly?: boolean;
        peersOnly?: boolean;
        unreadOnly?: boolean;
        machineId?: string;
        limit?: number;
        includeSelf?: boolean;
    }): Promise<{
        currentSessionId: string;
        sessions: Array<{
            sessionId: string;
            isCurrent: boolean;
            active: boolean;
            hibernated: boolean;
            onlinePeer: boolean;
            busy: boolean | null;
            busyReason: string | null;
            unread: boolean | null;
            taskCompleted: number | null;
            completionDismissedAt: number | null;
            title: string | null;
            flavor: string | null;
            machineId: string | null;
            host: string | null;
            path: string | null;
            updatedAt: number;
            lastMessageAt: number | null;
        }>;
    }> {
        const limit = Math.min(200, Math.max(1, opts?.limit ?? 50));
        const res = await axios.get(`${configuration.serverUrl}/v1/sessions`, {
            headers: { Authorization: `Bearer ${this.token}` },
            params: { limit: Math.min(200, Math.max(limit * 2, 50)) },
            timeout: 15_000,
        });
        const rows: Array<{
            id: string;
            active: boolean;
            hibernated?: boolean;
            hibernatedAt?: number | null;
            updatedAt: number;
            lastMessageAt: number | null;
            metadata?: string;
            agentState?: string | null;
        }> = Array.isArray(res.data?.sessions) ? res.data.sessions : [];

        const accountKey = await this.loadOrchestratorKey();
        const cachedDirectory = readPeerDirectoryCache(accountKey);
        const cacheUpserts: PeerDirectoryEntry[] = [];
        const cacheRemovals: string[] = [];
        const localMachineId = this.metadata?.machineId ?? null;
        const localHost = this.metadata?.host ?? hostname();

        const filteredRows = rows.filter((row) => {
            if ((opts?.activeOnly || opts?.unreadOnly) && !row.active) return false;
            if (opts?.peersOnly && !row.active) return false;
            if (!opts?.includeSelf && row.id === this.sessionId) return false;
            return true;
        });

        const results: Array<{
            sessionId: string;
            isCurrent: boolean;
            active: boolean;
            hibernated: boolean;
            onlinePeer: boolean;
            busy: boolean | null;
            busyReason: string | null;
            unread: boolean | null;
            taskCompleted: number | null;
            completionDismissedAt: number | null;
            title: string | null;
            flavor: string | null;
            machineId: string | null;
            host: string | null;
            path: string | null;
            updatedAt: number;
            lastMessageAt: number | null;
        }> = [];

        const concurrency = 8;
        let cursor = 0;
        const worker = async () => {
            while (cursor < filteredRows.length) {
                const row = filteredRows[cursor++];
                if (row.id === this.sessionId) {
                    if (this.isPeerPrivate()) {
                        cacheRemovals.push(this.sessionId);
                        continue;
                    }
                    const busyState = this.getPeerBusyState();
                    const ownTaskCompleted = this.agentState?.taskCompleted ?? null;
                    const ownCompletionDismissedAt = this.metadata?.completionDismissedAt ?? null;
                    const ownUnread = isSessionCompletionUnread({
                        active: true,
                        lifecycleState: this.metadata?.lifecycleState,
                        taskCompleted: ownTaskCompleted,
                        completionDismissedAt: ownCompletionDismissedAt,
                    });
                    const ownEntry = {
                        sessionId: this.sessionId,
                        title: this.metadata?.summary?.text ?? this.metadata?.name ?? null,
                        flavor: this.metadata?.flavor ?? null,
                        machineId: this.metadata?.machineId ?? null,
                        host: this.metadata?.host ?? null,
                        path: this.metadata?.path ?? null,
                        updatedAt: row.updatedAt,
                    };
                    cacheUpserts.push(ownEntry);
                    if (opts?.machineId && ownEntry.machineId !== opts.machineId) {
                        continue;
                    }
                    if (opts?.unreadOnly && !ownUnread) {
                        continue;
                    }
                    results.push({
                        sessionId: this.sessionId,
                        isCurrent: true,
                        active: true,
                        hibernated: false,
                        onlinePeer: true,
                        busy: busyState.busy,
                        busyReason: busyState.reason,
                        unread: ownUnread,
                        taskCompleted: ownTaskCompleted,
                        completionDismissedAt: ownCompletionDismissedAt,
                        title: ownEntry.title,
                        flavor: ownEntry.flavor,
                        machineId: ownEntry.machineId,
                        host: ownEntry.host,
                        path: ownEntry.path,
                        updatedAt: row.updatedAt,
                        lastMessageAt: row.lastMessageAt ?? null,
                    });
                    continue;
                }

                const isHibernated = Boolean(row.hibernated);
                let peerInfo: PeerSessionInfo | null = null;
                // Never probe hibernated sessions with session-peer-info: they are already idle
                // and asleep on disk, and probing them must not wake their CLI processes.
                if (row.active && !isHibernated) {
                    try {
                        const sealedReq = sealPeerPayload({
                            v: 1,
                            purpose: 'session-peer-info',
                            fromSessionId: this.sessionId,
                            targetSessionId: row.id,
                            issuedAt: Date.now(),
                        }, accountKey);
                        const sealedRes = await this.callMachineRpc(`${row.id}:${SESSION_PEER_INFO_RPC}`, sealedReq, 2_000);
                        const opened = openPeerPayload<{ info: PeerSessionInfo }>(sealedRes, accountKey, {
                            purpose: 'session-peer-response',
                        });
                        peerInfo = opened.info;
                    } catch {
                        // Peer offline or older CLI without session-peer-info
                    }
                }

                if (peerInfo?.peerPrivate) {
                    cacheRemovals.push(row.id);
                    continue;
                }

                const isOnlinePeer = peerInfo !== null || (row.active && isHibernated);
                if (opts?.peersOnly && !isOnlinePeer) {
                    continue;
                }

                if (peerInfo) {
                    cacheUpserts.push({
                        sessionId: row.id,
                        title: peerInfo.title ?? null,
                        flavor: peerInfo.flavor ?? null,
                        machineId: peerInfo.machineId ?? null,
                        host: peerInfo.host ?? null,
                        path: peerInfo.path ?? null,
                        updatedAt: row.updatedAt,
                    });
                }

                // Fallback for offline or older-CLI sessions:
                // 1) decryptable server metadata (legacy or local dataKey snapshot), 2) sealed local peer cache, 3) local session binding
                const fallbackMeta = !peerInfo ? this.tryDecryptSessionBlob<Metadata>(row.id, row.metadata) : null;
                if (fallbackMeta?.peerAccess === 'private') {
                    cacheRemovals.push(row.id);
                    continue;
                }
                const fallbackAgentState = !peerInfo && row.active
                    ? this.tryDecryptSessionBlob<AgentState>(row.id, row.agentState)
                    : null;

                const cached = !peerInfo ? cachedDirectory[row.id] ?? null : null;
                let localBinding: { provider?: string; cwd?: string } | null = null;
                if (!peerInfo) {
                    try {
                        localBinding = readSessionBinding(row.id);
                    } catch {
                        localBinding = null;
                    }
                }

                const machineId = peerInfo?.machineId
                    ?? fallbackMeta?.machineId
                    ?? cached?.machineId
                    ?? (localBinding ? localMachineId : null);
                if (opts?.machineId && machineId !== opts.machineId) {
                    continue;
                }

                const taskCompleted = peerInfo?.taskCompleted !== undefined
                    ? peerInfo.taskCompleted
                    : (fallbackAgentState?.taskCompleted ?? null);
                const completionDismissedAt = peerInfo?.completionDismissedAt !== undefined
                    ? peerInfo.completionDismissedAt
                    : (fallbackMeta?.completionDismissedAt ?? null);
                let unread: boolean | null;
                if (!row.active) {
                    unread = false;
                } else if (typeof peerInfo?.unread === 'boolean') {
                    unread = peerInfo.unread;
                } else if (fallbackMeta || fallbackAgentState) {
                    unread = isSessionCompletionUnread({
                        active: row.active,
                        lifecycleState: fallbackMeta?.lifecycleState,
                        taskCompleted,
                        completionDismissedAt,
                    });
                } else {
                    unread = null;
                }

                if (opts?.unreadOnly && unread !== true) {
                    continue;
                }

                results.push({
                    sessionId: row.id,
                    isCurrent: false,
                    active: row.active,
                    hibernated: isHibernated,
                    onlinePeer: isOnlinePeer,
                    busy: peerInfo ? Boolean(peerInfo.busy) : (isHibernated ? false : null),
                    busyReason: peerInfo?.busyReason ?? null,
                    unread,
                    taskCompleted,
                    completionDismissedAt,
                    title: peerInfo?.title ?? fallbackMeta?.summary?.text ?? fallbackMeta?.name ?? cached?.title ?? null,
                    flavor: peerInfo?.flavor ?? fallbackMeta?.flavor ?? cached?.flavor ?? localBinding?.provider ?? null,
                    machineId,
                    host: peerInfo?.host ?? fallbackMeta?.host ?? cached?.host ?? (localBinding ? localHost : null),
                    path: peerInfo?.path ?? fallbackMeta?.path ?? cached?.path ?? localBinding?.cwd ?? null,
                    updatedAt: row.updatedAt,
                    lastMessageAt: row.lastMessageAt ?? null,
                });
            }
        };

        await Promise.all(Array.from({ length: Math.min(concurrency, filteredRows.length) }, () => worker()));
        updatePeerDirectoryCache(accountKey, { upsert: cacheUpserts, removeIds: cacheRemovals });

        // Sort callable online peers first, then most recently updated
        results.sort((a, b) => {
            if (a.onlinePeer !== b.onlinePeer) {
                return a.onlinePeer ? -1 : 1;
            }
            return b.updatedAt - a.updatedAt;
        });

        return {
            currentSessionId: this.sessionId,
            sessions: results.slice(0, limit),
        };
    }

    async peerReadSession(opts: {
        sessionId: string;
        limit?: number;
        afterSeq?: number;
        beforeSeq?: number;
        seq?: number;
        charOffset?: number;
        maxChars?: number;
        asParent?: boolean;
        includeMessages?: boolean;
    }): Promise<{
        sessionId: string;
        title: string | null;
        status: string | null;
        busy: boolean | null;
        busyReason: string | null;
        hasMore: boolean;
        oldestSeq: number | null;
        newestSeq: number | null;
        totalReturnedChars: number;
        messageCount: number;
        quotedData: string;
        messages?: PeerReadableMessage[];
    }> {
        if (opts.sessionId === this.sessionId) {
            throw new Error('Cannot use cross-session read on the current session itself.');
        }
        this.validatePeerReadRange(opts);
        const accountKey = await this.loadOrchestratorKey();
        const sealedReq = sealPeerPayload({
            v: 1,
            purpose: 'session-peer-read',
            fromSessionId: this.sessionId,
            targetSessionId: opts.sessionId,
            ...(opts.asParent ? { asParent: true } : {}),
            limit: opts.limit ?? 20,
            ...(opts.afterSeq !== undefined ? { afterSeq: opts.afterSeq } : {}),
            ...(opts.beforeSeq !== undefined ? { beforeSeq: opts.beforeSeq } : {}),
            ...(opts.seq !== undefined ? { seq: opts.seq } : {}),
            ...(opts.charOffset !== undefined ? { charOffset: opts.charOffset } : {}),
            ...(opts.maxChars !== undefined ? { maxChars: opts.maxChars } : {}),
            issuedAt: Date.now(),
        }, accountKey);

        let sealedRes: unknown;
        try {
            sealedRes = await this.callMachineRpc(`${opts.sessionId}:${SESSION_PEER_READ_RPC}`, sealedReq, 15_000);
        } catch (error) {
            const err = new Error(
                `Target session "${opts.sessionId}" is offline or running an older Happy CLI that does not support cross-session read (${error instanceof Error ? error.message : String(error)}).`,
            );
            (err as any).code = 'session_offline';
            throw err;
        }

        const opened = openPeerPayload<PeerReadResult | { ok: false; code?: string; error?: string }>(sealedRes, accountKey, {
            purpose: 'session-peer-response',
        });
        if (!opened.ok) {
            const err = new Error(opened.error || 'Target session refused read request');
            (err as any).code = opened.code || 'peer_read_refused';
            throw err;
        }

        const messages = Array.isArray(opened.messages) ? opened.messages : [];
        const oldestSeq = opened.oldestSeq !== undefined
            ? opened.oldestSeq
            : (messages.length > 0 ? messages[0].seq : null);
        const newestSeq = opened.newestSeq !== undefined
            ? opened.newestSeq
            : (messages.length > 0 ? messages[messages.length - 1].seq : null);
        const totalReturnedChars = typeof opened.totalReturnedChars === 'number'
            ? opened.totalReturnedChars
            : messages.reduce((sum, m) => sum + (typeof m.text === 'string' ? m.text.length : 0), 0);

        return {
            sessionId: opened.sessionId,
            title: opened.title,
            status: opened.status ?? null,
            busy: opened.busy ?? null,
            busyReason: opened.busyReason ?? null,
            hasMore: opened.hasMore,
            oldestSeq,
            newestSeq,
            totalReturnedChars,
            messageCount: messages.length,
            quotedData: formatQuotedSessionData(opened.sessionId, messages, {
                commandPrefix: opts.asParent ? 'happy subsession read' : 'happy session read',
            }),
            ...(opts.includeMessages ? { messages } : {}),
        };
    }

    async peerSendToSession(opts: {
        sessionId: string;
        message: string;
        modelMode?: string;
        permissionMode?: string;
        asParent?: boolean;
    }): Promise<PeerSendResult> {
        let chainId: string = randomUUID();
        let depth = 1;
        let visited = [this.sessionId, opts.sessionId];
        let nextChainState: PeerCallChainState | null = null;

        if (!opts.asParent) {
            const nextChain = computeNextPeerCallChain(
                this.peerCallChain,
                this.sessionId,
                opts.sessionId,
                resolveMaxPeerCallDepth(),
            );
            if (!nextChain.ok) {
                const err = new Error(nextChain.reason);
                (err as any).code = nextChain.code;
                (err as any).details = { depth: nextChain.depth, maxDepth: nextChain.maxDepth };
                throw err;
            }
            chainId = nextChain.next.chainId;
            depth = nextChain.next.depth;
            visited = nextChain.next.visited;
            nextChainState = nextChain.next;
        }

        const accountKey = await this.loadOrchestratorKey();
        const sealedReq = sealPeerPayload({
            v: 1,
            purpose: 'session-peer-send',
            fromSessionId: this.sessionId,
            fromTitle: this.metadata?.summary?.text ?? this.metadata?.name ?? null,
            fromMachineId: this.metadata?.machineId ?? null,
            targetSessionId: opts.sessionId,
            ...(opts.asParent ? { asParent: true } : {}),
            message: opts.message,
            ...(opts.modelMode ? { modelMode: opts.modelMode } : {}),
            ...(opts.permissionMode ? { permissionMode: opts.permissionMode } : {}),
            chainId,
            depth,
            visited,
            issuedAt: Date.now(),
        }, accountKey);

        let sealedRes: unknown;
        try {
            sealedRes = await this.callMachineRpc(`${opts.sessionId}:${SESSION_PEER_SEND_RPC}`, sealedReq, 15_000);
        } catch (error) {
            const err = new Error(
                `Target session "${opts.sessionId}" is offline or unreachable for cross-session send (${error instanceof Error ? error.message : String(error)}).`,
            );
            (err as any).code = 'session_offline';
            throw err;
        }

        const result = openPeerPayload<PeerSendResult>(sealedRes, accountKey, {
            purpose: 'session-peer-response',
        });
        if (!result.accepted) {
            const err = new Error(result.reason || 'Target session refused cross-session message');
            (err as any).code = result.code || 'peer_send_refused';
            (err as any).details = {
                sessionId: opts.sessionId,
                ...(result.depth !== undefined ? { depth: result.depth, maxDepth: result.maxDepth } : {}),
            };
            throw err;
        }

        // Update caller's chain state for peer-to-peer calls (not parent->subsession ownership)
        if (nextChainState) {
            this.peerCallChain = nextChainState;
        }
        return result;
    }

    private resolvePeerSpawnAgent(opts: {
        agent?: string;
        qoderBuild?: 'intl' | 'cn';
        resumeSubsessionId?: string;
    }): {
        effectiveAgent: string;
        displayAgent: string;
        spawnAgent: string | undefined;
        qoderBuild: 'intl' | 'cn' | undefined;
    } {
        const inheritedFromParent = !opts.agent && !opts.resumeSubsessionId;
        const requestedOrInherited = opts.agent ?? (opts.resumeSubsessionId ? undefined : (this.metadata?.flavor ?? 'claude'));
        const isQoderCn = requestedOrInherited === 'qodercn';
        const spawnAgent = isQoderCn ? 'qoder' : requestedOrInherited;
        const effectiveAgent = requestedOrInherited ?? this.metadata?.flavor ?? 'claude';
        const qoderBuild: 'intl' | 'cn' | undefined = isQoderCn
            ? 'cn'
            : (spawnAgent === 'qoder' || !spawnAgent)
                ? (opts.qoderBuild ?? (inheritedFromParent && spawnAgent === 'qoder' ? this.metadata?.qoderBuild : undefined))
                : undefined;
        const displayAgent = isQoderCn || (inheritedFromParent && spawnAgent === 'qoder' && qoderBuild === 'cn')
            ? 'qodercn'
            : effectiveAgent;
        return { effectiveAgent, displayAgent, spawnAgent, qoderBuild };
    }

    private resolveCurrentSessionModelMode(): string | undefined {
        const observed = this.lastObservedModelMode?.trim();
        if (observed && observed !== MODEL_MODE_DEFAULT) {
            return observed;
        }
        return this.extractCurrentModelMode(this.metadata) ?? undefined;
    }

    private resolveInheritedSubsessionModelMode(resolvedAgent: {
        effectiveAgent: string;
        spawnAgent: string | undefined;
        qoderBuild: 'intl' | 'cn' | undefined;
    }): string | undefined {
        const parentFlavor = this.metadata?.flavor ?? 'claude';
        const parentAgent = parentFlavor === 'qodercn' ? 'qoder' : parentFlavor;
        const rawTargetAgent = resolvedAgent.spawnAgent ?? resolvedAgent.effectiveAgent;
        const targetAgent = rawTargetAgent === 'qodercn' ? 'qoder' : rawTargetAgent;
        if (targetAgent !== parentAgent) {
            return undefined;
        }
        if (targetAgent === 'qoder') {
            const parentQoderBuild = parentFlavor === 'qodercn' ? 'cn' : (this.metadata?.qoderBuild ?? 'intl');
            const targetQoderBuild = rawTargetAgent === 'qodercn' ? 'cn' : (resolvedAgent.qoderBuild ?? 'intl');
            if (targetQoderBuild !== parentQoderBuild) {
                return undefined;
            }
        }
        return this.resolveCurrentSessionModelMode();
    }

    async peerCreateSession(opts: {
        machineId?: string;
        directory?: string;
        agent?: string;
        qoderBuild?: 'intl' | 'cn';
        title?: string;
        createDirectory?: boolean;
        useWorktree?: boolean;
        prompt?: string;
        modelMode?: string;
        permissionMode?: string;
        notificationsMuted?: boolean;
        resumeSubsessionId?: string;
        resumeSessionId?: string;
        worktreeBasePath?: string;
        worktreeBranchName?: string;
        subsession?: {
            parentSessionId: string;
            rootSessionId?: string;
            depth: number;
            batchId?: string;
            batchSize?: number;
        };
    }): Promise<{
        sessionId: string;
        machineId: string;
        directory: string;
        permissionMode: PermissionMode;
        notificationsMuted: boolean;
        worktreeBasePath?: string;
        worktreeBranchName?: string;
        initialMessage?: PeerSendResult;
        note?: string;
    }> {
        const targetMachineId = opts.machineId ?? this.metadata?.machineId;
        if (!targetMachineId) {
            throw new Error('Pass --machine <machineId> (current session has no machineId metadata).');
        }
        const resolvedAgent = this.resolvePeerSpawnAgent(opts);
        const effectivePermissionMode = opts.permissionMode !== undefined
            ? validatePermissionModeForAgent(resolvedAgent.effectiveAgent, opts.permissionMode)
            : resolveInheritedSubsessionPermissionMode(this.lastObservedPermissionMode, resolvedAgent.effectiveAgent);
        const effectiveNotificationsMuted = opts.notificationsMuted ?? Boolean(opts.subsession);
        const isSameMachine = !this.metadata?.machineId || targetMachineId === this.metadata.machineId;
        const explicitDirectory = opts.directory?.trim();
        // When targeting a remote machine without an explicit directory, omit it so the remote
        // daemon defaults to the remote machine's $HOME instead of failing on a local path.
        const directory = explicitDirectory
            || (isSameMachine && !opts.resumeSubsessionId ? this.metadata?.path : undefined);
        if (isSameMachine && !opts.resumeSubsessionId && !directory) {
            throw new Error('Pass --directory <path> for the new session.');
        }

        const requestedModelMode = opts.modelMode?.trim() || undefined;
        const accountKey = await this.loadOrchestratorKey();
        const sealedReq = sealPeerPayload({
            v: 1,
            purpose: 'session-peer-spawn',
            fromSessionId: this.sessionId,
            targetMachineId,
            ...(directory ? { directory } : {}),
            ...(resolvedAgent.spawnAgent ? { agent: resolvedAgent.spawnAgent } : {}),
            ...(resolvedAgent.qoderBuild ? { qoderBuild: resolvedAgent.qoderBuild } : {}),
            ...(requestedModelMode ? { modelMode: requestedModelMode } : {}),
            permissionMode: effectivePermissionMode,
            ...(opts.notificationsMuted !== undefined || opts.subsession
                ? { notificationsMuted: effectiveNotificationsMuted }
                : {}),
            ...(opts.title ? { sessionTitle: opts.title } : {}),
            ...(opts.createDirectory ? { createDirectory: true } : {}),
            ...(opts.useWorktree ? { useWorktree: true } : {}),
            ...(opts.resumeSubsessionId ? { resumeSubsessionId: opts.resumeSubsessionId } : {}),
            ...(opts.resumeSessionId ? { resumeSessionId: opts.resumeSessionId } : {}),
            ...(opts.worktreeBasePath ? { worktreeBasePath: opts.worktreeBasePath } : {}),
            ...(opts.worktreeBranchName ? { worktreeBranchName: opts.worktreeBranchName } : {}),
            ...(opts.subsession ? { subsession: opts.subsession } : {}),
            issuedAt: Date.now(),
        }, accountKey);

        const sealedRes = await this.callMachineRpc(`${targetMachineId}:${SESSION_PEER_SPAWN_RPC}`, sealedReq, 30_000);
        const opened = openPeerPayload<
            | {
                ok: true;
                sessionId: string;
                machineId: string;
                directory: string;
                worktreeBasePath?: string;
                worktreeBranchName?: string;
            }
            | { ok: false; code?: string; error?: string }
        >(sealedRes, accountKey, { purpose: 'session-peer-response' });

        if (!opened.ok) {
            const err = new Error(opened.error || 'Failed to create session on target machine');
            (err as any).code = opened.code || 'spawn_failed';
            throw err;
        }

        const baseResult = {
            sessionId: opened.sessionId,
            machineId: opened.machineId,
            directory: opened.directory,
            permissionMode: effectivePermissionMode,
            notificationsMuted: effectiveNotificationsMuted,
            ...(opened.worktreeBasePath ? { worktreeBasePath: opened.worktreeBasePath } : {}),
            ...(opened.worktreeBranchName ? { worktreeBranchName: opened.worktreeBranchName } : {}),
        };

        const initialPrompt = opts.prompt?.trim();
        if (initialPrompt) {
            const bootWaitMs = opts.resumeSubsessionId ? 30_000 : 15_000;
            const deadline = Date.now() + bootWaitMs;
            let lastError: unknown = null;
            while (Date.now() < deadline) {
                try {
                    const initialMessage = await this.peerSendToSession({
                        sessionId: opened.sessionId,
                        message: initialPrompt,
                        modelMode: requestedModelMode,
                        permissionMode: effectivePermissionMode,
                        asParent: Boolean(opts.subsession),
                    });
                    return {
                        ...baseResult,
                        initialMessage,
                    };
                } catch (error: any) {
                    lastError = error;
                    const code = typeof error?.code === 'string' ? error.code : '';
                    const msg = error instanceof Error ? error.message : String(error);
                    const isBooting = code === 'session_offline' || (code === 'session_busy' && msg.includes('(starting)'));
                    if (!isBooting) {
                        throw error;
                    }
                    await new Promise((resolve) => setTimeout(resolve, 400));
                }
            }
            throw lastError instanceof Error
                ? lastError
                : new Error(`Session ${opened.sessionId} started, but initial prompt delivery timed out.`);
        }

        if (opts.modelMode) {
            return {
                ...baseResult,
                note: 'Session created without an initial prompt; pass --model on your first `happy session send` (or pass --prompt on `happy session create`) so the model setting takes effect on the first turn.',
            };
        }

        return baseResult;
    }

    // ─── First-Class Subsessions ──────────────────────────────────────────

    async subsessionCreate(tasks: Array<{
        machineId?: string;
        directory?: string;
        agent?: string;
        qoderBuild?: 'intl' | 'cn';
        title?: string;
        createDirectory?: boolean;
        useWorktree?: boolean;
        prompt: string;
        modelMode?: string;
        permissionMode?: string;
        notificationsMuted?: boolean;
    }>): Promise<{
        parentSessionId: string;
        batchId: string | null;
        subsessions: Array<{
            sessionId: string;
            machineId: string;
            directory: string;
            title?: string;
            agent?: string;
            modelMode?: string;
            permissionMode: string;
            notificationsMuted: boolean;
            worktreeBasePath?: string;
            worktreeBranchName?: string;
            status: 'running';
        }>;
        failed?: Array<{
            index: number;
            title?: string;
            error: string;
            code?: string;
        }>;
        next: {
            hint: string;
        };
    }> {
        const ownSubMeta = this.getSubsessionMetadata();
        const currentDepth = ownSubMeta?.depth ?? 0;
        const nextDepth = currentDepth + 1;
        if (nextDepth > SUBSESSION_MAX_DEPTH) {
            const err = new Error(`Subsession nesting depth limit (${SUBSESSION_MAX_DEPTH}) reached; cannot spawn deeper subsessions.`);
            (err as any).code = 'subsession_depth_limit_reached';
            (err as any).details = { currentDepth, maxDepth: SUBSESSION_MAX_DEPTH };
            throw err;
        }

        const rootSessionId = ownSubMeta?.rootSessionId ?? ownSubMeta?.parentSessionId ?? this.sessionId;
        const batchId = tasks.length > 1 ? randomUUID() : null;
        const batchSize = tasks.length > 1 ? tasks.length : undefined;

        const settled = await Promise.allSettled(tasks.map(async (task) => {
            const resolvedAgent = this.resolvePeerSpawnAgent({
                agent: task.agent,
                qoderBuild: task.qoderBuild,
            });
            const permissionMode = resolveSubsessionPermissionModeForAgent(
                task.permissionMode,
                resolvedAgent.effectiveAgent,
                this.lastObservedPermissionMode,
            );
            const explicitModelMode = task.modelMode?.trim() || undefined;
            const effectiveModelMode = explicitModelMode ?? this.resolveInheritedSubsessionModelMode(resolvedAgent);
            const created = await this.peerCreateSession({
                machineId: task.machineId,
                directory: task.directory,
                agent: task.agent,
                qoderBuild: task.qoderBuild,
                title: task.title,
                createDirectory: task.createDirectory,
                useWorktree: task.useWorktree,
                prompt: task.prompt,
                modelMode: effectiveModelMode,
                permissionMode,
                notificationsMuted: task.notificationsMuted ?? true,
                subsession: {
                    parentSessionId: this.sessionId,
                    rootSessionId,
                    depth: nextDepth,
                    ...(batchId ? { batchId, batchSize } : {}),
                },
            });
            return {
                sessionId: created.sessionId,
                machineId: created.machineId,
                directory: created.directory,
                ...(task.title ? { title: task.title } : {}),
                agent: resolvedAgent.displayAgent,
                ...(effectiveModelMode ? { modelMode: effectiveModelMode } : {}),
                permissionMode,
                notificationsMuted: created.notificationsMuted,
                ...(created.worktreeBasePath ? { worktreeBasePath: created.worktreeBasePath } : {}),
                ...(created.worktreeBranchName ? { worktreeBranchName: created.worktreeBranchName } : {}),
                status: 'running' as const,
                qoderBuild: resolvedAgent.qoderBuild,
            };
        }));

        const subsessions: Array<{
            sessionId: string;
            machineId: string;
            directory: string;
            title?: string;
            agent?: string;
            modelMode?: string;
            permissionMode: string;
            notificationsMuted: boolean;
            worktreeBasePath?: string;
            worktreeBranchName?: string;
            status: 'running';
        }> = [];
        const cacheUpserts: PeerDirectoryEntry[] = [];
        const failed: Array<{ index: number; title?: string; error: string; code?: string }> = [];

        settled.forEach((entry, index) => {
            if (entry.status === 'fulfilled') {
                const { qoderBuild, ...publicSub } = entry.value;
                subsessions.push(publicSub);
                cacheUpserts.push({
                    sessionId: publicSub.sessionId,
                    title: publicSub.title ?? null,
                    flavor: publicSub.agent ?? null,
                    machineId: publicSub.machineId,
                    host: null,
                    path: publicSub.directory,
                    updatedAt: Date.now(),
                    modelMode: publicSub.modelMode ?? null,
                    permissionMode: publicSub.permissionMode,
                    worktreeBranch: publicSub.worktreeBranchName ?? null,
                    worktreeBasePath: publicSub.worktreeBasePath ?? null,
                    qoderBuild: qoderBuild ?? null,
                });
            } else {
                const reason = entry.reason;
                failed.push({
                    index,
                    ...(tasks[index]?.title ? { title: tasks[index].title } : {}),
                    error: reason instanceof Error ? reason.message : String(reason),
                    ...(typeof reason?.code === 'string' ? { code: reason.code } : {}),
                });
            }
        });

        if (cacheUpserts.length > 0) {
            try {
                const accountKey = await this.loadOrchestratorKey();
                updatePeerDirectoryCache(accountKey, { upsert: cacheUpserts });
            } catch {
                // Best-effort cache update
            }
        }

        if (subsessions.length === 0 && failed.length > 0) {
            const first = failed[0];
            const err = new Error(first.error);
            if (first.code) (err as any).code = first.code;
            throw err;
        }

        return {
            parentSessionId: this.sessionId,
            batchId,
            subsessions,
            ...(failed.length > 0 ? { failed } : {}),
            next: {
                hint: 'Subsessions run asynchronously. End your turn and wait for <subsession-callback>; do not poll.',
            },
        };
    }

    async subsessionList(opts?: {
        activeOnly?: boolean;
        unreadOnly?: boolean;
        batchId?: string;
        limit?: number;
    }): Promise<{
        parentSessionId: string;
        summary: {
            total: number;
            running: number;
            completed: number;
            failed: number;
            stopped: number;
            archived: number;
        };
        subsessions: Array<{
            sessionId: string;
            parentSessionId: string;
            depth: number;
            batchId: string | null;
            status: string;
            active: boolean;
            online: boolean;
            busy: boolean | null;
            busyReason: string | null;
            unread: boolean | null;
            taskCompleted: number | null;
            completionDismissedAt: number | null;
            title: string | null;
            flavor: string | null;
            modelMode: string | null;
            permissionMode: string | null;
            worktreeBranch: string | null;
            machineId: string | null;
            host: string | null;
            path: string | null;
            outputSummary: string | null;
            lastError: string | null;
            createdAt: number;
            updatedAt: number;
            lastMessageAt: number | null;
        }>;
    }> {
        const res = await axios.get(`${configuration.serverUrl}/v1/subsessions`, {
            headers: { Authorization: `Bearer ${this.token}` },
            params: {
                parentSessionId: this.sessionId,
                ...(opts?.batchId ? { batchId: opts.batchId } : {}),
                includeArchived: (opts?.activeOnly || opts?.unreadOnly) ? false : true,
                limit: Math.min(200, Math.max(1, opts?.limit ?? 50)),
            },
            timeout: 15_000,
        });
        const rawRows: Array<{
            id: string;
            parentSessionId: string;
            depth: number;
            batchId: string | null;
            status: string;
            active: boolean;
            hibernated?: boolean;
            createdAt: number;
            updatedAt: number;
            lastMessageAt: number | null;
            metadata?: string;
            agentState?: string | null;
            sealedSummary?: string | null;
            lastEndedAt?: number | null;
        }> = Array.isArray(res.data?.data?.subsessions) ? res.data.data.subsessions : [];
        const rows = opts?.batchId
            ? rawRows.filter((row) => row.batchId === opts.batchId)
            : rawRows;

        const accountKey = await this.loadOrchestratorKey();
        const cachedDirectory = readPeerDirectoryCache(accountKey);
        const cacheUpserts: PeerDirectoryEntry[] = [];
        const localMachineId = this.metadata?.machineId ?? null;
        const localHost = this.metadata?.host ?? hostname();

        const subsessions = await Promise.all(rows.map(async (row) => {
            let peerInfo: PeerSessionInfo | null = null;
            if (row.active && !row.hibernated) {
                try {
                    const sealedReq = sealPeerPayload({
                        v: 1,
                        purpose: 'session-peer-info',
                        fromSessionId: this.sessionId,
                        targetSessionId: row.id,
                        issuedAt: Date.now(),
                    }, accountKey);
                    const sealedRes = await this.callMachineRpc(`${row.id}:${SESSION_PEER_INFO_RPC}`, sealedReq, 2_000);
                    const opened = openPeerPayload<{ info: PeerSessionInfo }>(sealedRes, accountKey, {
                        purpose: 'session-peer-response',
                    });
                    peerInfo = opened.info;
                } catch {
                    // Offline or not answering RPC
                }
            }

            const snap = this.resolveSubsessionSnapshot({
                sessionId: row.id,
                peerInfo,
                sealedSummary: row.sealedSummary,
                rawMetadata: row.metadata,
                accountKey,
                cachedDirectory,
                localMachineId,
                localHost,
            });
            const outputSummary = snap.lastSummary
                ? (snap.lastSummary.length > 300 ? `${snap.lastSummary.slice(0, 300)}...` : snap.lastSummary)
                : null;

            if ((peerInfo && !peerInfo.peerPrivate) || snap.openedSummary) {
                cacheUpserts.push({
                    sessionId: row.id,
                    title: snap.title,
                    flavor: snap.flavor,
                    machineId: snap.machineId,
                    host: snap.host,
                    path: snap.path,
                    updatedAt: row.updatedAt,
                    modelMode: snap.modelMode,
                    permissionMode: snap.permissionMode,
                    worktreeBranch: snap.worktreeBranch,
                    worktreeBasePath: snap.worktreeBasePath,
                    ...(snap.openedSummary?.summary !== undefined ? { lastSummary: snap.openedSummary.summary } : {}),
                    lastError: snap.lastError,
                    nativeSessionId: snap.nativeSessionId,
                    qoderBuild: snap.qoderBuild,
                });
            }

            const fallbackMeta = !peerInfo ? this.tryDecryptSessionBlob<Metadata>(row.id, row.metadata) : null;
            const fallbackAgentState = !peerInfo && row.active
                ? this.tryDecryptSessionBlob<AgentState>(row.id, row.agentState)
                : null;
            const taskCompleted = peerInfo?.taskCompleted !== undefined
                ? peerInfo.taskCompleted
                : (fallbackAgentState?.taskCompleted ?? null);
            const completionDismissedAt = peerInfo?.completionDismissedAt !== undefined
                ? peerInfo.completionDismissedAt
                : (fallbackMeta?.completionDismissedAt ?? null);
            let unread: boolean | null;
            if (!row.active || row.status === 'archived') {
                unread = false;
            } else if (typeof peerInfo?.unread === 'boolean') {
                unread = peerInfo.unread;
            } else if (fallbackMeta || fallbackAgentState) {
                unread = isSessionCompletionUnread({
                    active: row.active,
                    lifecycleState: fallbackMeta?.lifecycleState,
                    taskCompleted,
                    completionDismissedAt,
                });
            } else {
                unread = null;
            }

            return {
                sessionId: row.id,
                parentSessionId: row.parentSessionId,
                depth: row.depth,
                batchId: row.batchId,
                status: row.status,
                active: row.active,
                online: peerInfo !== null,
                busy: peerInfo ? Boolean(peerInfo.busy) : null,
                busyReason: peerInfo?.busyReason ?? null,
                unread,
                taskCompleted,
                completionDismissedAt,
                title: snap.title,
                flavor: snap.flavor,
                modelMode: snap.modelMode,
                permissionMode: snap.permissionMode,
                worktreeBranch: snap.worktreeBranch,
                machineId: snap.machineId,
                host: snap.host,
                path: snap.path,
                outputSummary,
                lastError: snap.lastError,
                createdAt: row.createdAt,
                updatedAt: row.updatedAt,
                lastMessageAt: row.lastMessageAt ?? null,
            };
        }));

        if (cacheUpserts.length > 0) {
            updatePeerDirectoryCache(accountKey, { upsert: cacheUpserts });
        }

        const filteredSubsessions = opts?.unreadOnly
            ? subsessions.filter((sub) => sub.unread === true)
            : subsessions;

        const summary = {
            total: filteredSubsessions.length,
            running: 0,
            completed: 0,
            failed: 0,
            stopped: 0,
            archived: 0,
        };
        for (const sub of filteredSubsessions) {
            switch (sub.status) {
                case 'running':
                case 'awaiting_approval':
                    summary.running += 1;
                    break;
                case 'completed':
                    summary.completed += 1;
                    break;
                case 'failed':
                    summary.failed += 1;
                    break;
                case 'archived':
                    summary.archived += 1;
                    break;
                default:
                    summary.stopped += 1;
                    break;
            }
        }

        return {
            parentSessionId: this.sessionId,
            summary,
            subsessions: filteredSubsessions,
        };
    }

    private async fetchSubsessionRecord(subsessionId: string): Promise<{
        id: string;
        parentSessionId: string;
        depth: number;
        batchId: string | null;
        status: string;
        active: boolean;
        createdAt: number;
        updatedAt: number;
        lastMessageAt: number | null;
        metadata?: string;
        sealedSummary?: string | null;
        lastEndedAt?: number | null;
    }> {
        try {
            const res = await axios.get(
                `${configuration.serverUrl}/v1/subsessions/${encodeURIComponent(subsessionId)}`,
                {
                    headers: { Authorization: `Bearer ${this.token}` },
                    timeout: 15_000,
                },
            );
            const record = res.data?.data?.subsession;
            if (!record) {
                const err = new Error(`Subsession "${subsessionId}" was not found.`);
                (err as any).code = 'subsession_not_found';
                throw err;
            }
            return record;
        } catch (error: any) {
            if (axios.isAxiosError(error) && error.response?.status === 404) {
                const err = new Error(`Subsession "${subsessionId}" was not found.`);
                (err as any).code = 'subsession_not_found';
                throw err;
            }
            throw error;
        }
    }

    async subsessionRead(opts: {
        subsessionId: string;
        limit?: number;
        afterSeq?: number;
        beforeSeq?: number;
        seq?: number;
        charOffset?: number;
        maxChars?: number;
        includeMessages?: boolean;
    }): Promise<{
        sessionId: string;
        title: string | null;
        status: string | null;
        busy: boolean | null;
        busyReason: string | null;
        offline?: boolean;
        source?: 'live_rpc' | 'server_history' | 'callback_summary';
        hasMore: boolean;
        oldestSeq: number | null;
        newestSeq: number | null;
        totalReturnedChars: number;
        messageCount: number;
        quotedData: string;
        messages?: PeerReadableMessage[];
        lastError?: string | null;
        note?: string;
    }> {
        this.validatePeerReadRange(opts);
        try {
            return await this.peerReadSession({
                sessionId: opts.subsessionId,
                limit: opts.limit,
                afterSeq: opts.afterSeq,
                beforeSeq: opts.beforeSeq,
                seq: opts.seq,
                charOffset: opts.charOffset,
                maxChars: opts.maxChars,
                asParent: true,
                includeMessages: opts.includeMessages,
            });
        } catch (error: any) {
            if (error?.code !== 'session_offline') {
                throw error;
            }
        }

        // Offline fallback: read persisted server history (legacy encryption) or sealed callback summary (all accounts).
        const record = await this.fetchSubsessionRecord(opts.subsessionId);
        const accountKey = await this.loadOrchestratorKey();
        const snap = this.resolveSubsessionSnapshot({
            sessionId: opts.subsessionId,
            sealedSummary: record.sealedSummary,
            rawMetadata: record.metadata,
            accountKey,
        });

        if (this.encryptionVariant === 'legacy') {
            try {
                const {
                    messages: trimmed,
                    hasMore,
                    oldestSeq,
                    newestSeq,
                    totalReturnedChars,
                } = await this.fetchReadableSessionMessages(opts.subsessionId, {
                    limit: opts.limit,
                    afterSeq: opts.afterSeq,
                    beforeSeq: opts.beforeSeq,
                    seq: opts.seq,
                    charOffset: opts.charOffset,
                    maxChars: opts.maxChars,
                    variant: 'legacy',
                });
                if (trimmed.length > 0) {
                    return {
                        sessionId: opts.subsessionId,
                        title: snap.title,
                        status: record.status,
                        busy: false,
                        busyReason: null,
                        offline: true,
                        source: 'server_history',
                        hasMore,
                        oldestSeq,
                        newestSeq,
                        totalReturnedChars,
                        messageCount: trimmed.length,
                        quotedData: formatQuotedSessionData(opts.subsessionId, trimmed, {
                            commandPrefix: 'happy subsession read',
                        }),
                        ...(opts.includeMessages ? { messages: trimmed } : {}),
                        ...(snap.lastError ? { lastError: snap.lastError } : {}),
                    };
                }
            } catch {
                // Fall through to callback summary fallback
            }
        }

        const rawSummaryMessages: PeerReadableMessage[] = [];
        const createdAt = record.lastEndedAt ?? record.updatedAt;
        if (snap.lastSummary) {
            rawSummaryMessages.push({
                seq: 0,
                createdAt,
                role: 'assistant',
                text: snap.lastSummary,
            });
        }
        if (snap.lastError) {
            rawSummaryMessages.push({
                seq: rawSummaryMessages.length,
                createdAt,
                role: 'event',
                text: `Error: ${snap.lastError}`,
            });
        }

        const filteredSummary = opts.seq !== undefined
            ? rawSummaryMessages.filter((m) => m.seq === Math.floor(opts.seq!))
            : opts.afterSeq !== undefined
                ? rawSummaryMessages.filter((m) => m.seq > Math.floor(opts.afterSeq!))
                : opts.beforeSeq !== undefined
                    ? rawSummaryMessages.filter((m) => m.seq < Math.floor(opts.beforeSeq!))
                    : rawSummaryMessages;

        const isForward = opts.afterSeq !== undefined;
        const limit = Math.min(100, Math.max(1, typeof opts.limit === 'number' ? Math.floor(opts.limit) : 20));
        const limitedSummary = isForward ? filteredSummary.slice(0, limit) : filteredSummary.slice(-limit);
        const budgetedSummary = applyPeerReadBudget(limitedSummary, {
            maxTotalChars: opts.maxChars,
            charOffset: opts.charOffset,
            priority: isForward ? 'oldest' : 'newest',
        });

        return {
            sessionId: opts.subsessionId,
            title: snap.title,
            status: record.status,
            busy: false,
            busyReason: null,
            offline: true,
            source: 'callback_summary',
            hasMore: opts.seq !== undefined
                ? false
                : filteredSummary.length > limitedSummary.length || budgetedSummary.omittedByBudget,
            oldestSeq: budgetedSummary.oldestSeq,
            newestSeq: budgetedSummary.newestSeq,
            totalReturnedChars: budgetedSummary.totalReturnedChars,
            messageCount: budgetedSummary.messages.length,
            quotedData: formatQuotedSessionData(opts.subsessionId, budgetedSummary.messages, {
                commandPrefix: 'happy subsession read',
            }),
            ...(opts.includeMessages ? { messages: budgetedSummary.messages } : {}),
            ...(snap.lastError ? { lastError: snap.lastError } : {}),
            note: rawSummaryMessages.length > 0
                ? 'Subsession is offline; returning its persisted last-turn summary. Run `happy subsession send` to wake and resume it if needed.'
                : 'Subsession is offline and has no persisted summary yet. Run `happy subsession send` to wake and resume it.',
        };
    }

    async subsessionSend(opts: {
        subsessionId: string;
        message: string;
        modelMode?: string;
        permissionMode?: string;
    }): Promise<PeerSendResult> {
        const requestedPermissionOption = parseSubsessionPermissionModeOption(opts.permissionMode);
        let livePermissionMode: PermissionMode | undefined;
        if (requestedPermissionOption === 'default') {
            livePermissionMode = 'default';
        } else if (requestedPermissionOption === 'yolo') {
            let targetFlavor: string | null = null;
            try {
                const accountKey = await this.loadOrchestratorKey();
                targetFlavor = readPeerDirectoryCache(accountKey)[opts.subsessionId]?.flavor ?? null;
            } catch {
                // Best-effort cache lookup; receiver also normalizes "yolo" for parent sends
            }
            livePermissionMode = targetFlavor
                ? resolveDefaultSubsessionPermissionMode(targetFlavor)
                : 'yolo';
        }

        try {
            const liveResult = await this.peerSendToSession({
                sessionId: opts.subsessionId,
                message: opts.message,
                modelMode: opts.modelMode,
                permissionMode: livePermissionMode,
                asParent: true,
            });
            // Mark live subsession back to running on server now that delivery succeeded.
            await axios.post(
                `${configuration.serverUrl}/v1/subsessions/${encodeURIComponent(opts.subsessionId)}/reopen`,
                {},
                {
                    headers: { Authorization: `Bearer ${this.token}` },
                    timeout: 15_000,
                },
            ).catch(() => {});
            return liveResult;
        } catch (error: any) {
            if (error?.code !== 'session_offline') {
                throw error;
            }
        }

        // Offline wake & resume: resolve coordinates from server summary / cache / local binding
        // and respawn the subsession on its host machine with native session resume before delivering.
        const record = await this.fetchSubsessionRecord(opts.subsessionId);
        if (record.status === 'archived') {
            const err = new Error(
                `Subsession "${opts.subsessionId}" is archived and cannot be resumed. Create a new subsession instead.`,
            );
            (err as any).code = 'subsession_archived';
            throw err;
        }
        const accountKey = await this.loadOrchestratorKey();
        const snap = this.resolveSubsessionSnapshot({
            sessionId: opts.subsessionId,
            sealedSummary: record.sealedSummary,
            rawMetadata: record.metadata,
            accountKey,
        });
        if (!snap.machineId) {
            const err = new Error(
                `Subsession "${opts.subsessionId}" is offline and its host machineId could not be resolved for automatic wake/resume.`,
            );
            (err as any).code = 'session_offline';
            throw err;
        }

        const ownSubMeta = this.getSubsessionMetadata();
        const rootSessionId = ownSubMeta?.rootSessionId ?? ownSubMeta?.parentSessionId ?? this.sessionId;
        const effectivePermissionMode = requestedPermissionOption !== undefined
            ? resolveSubsessionPermissionModeForAgent(requestedPermissionOption, snap.flavor, this.lastObservedPermissionMode)
            : (snap.permissionMode ?? resolveSubsessionPermissionModeForAgent(undefined, snap.flavor, this.lastObservedPermissionMode));
        const effectiveModelMode = opts.modelMode ?? snap.modelMode ?? undefined;

        const woken = await this.peerCreateSession({
            machineId: snap.machineId,
            directory: snap.path ?? undefined,
            agent: snap.flavor ?? undefined,
            qoderBuild: snap.qoderBuild ?? undefined,
            title: snap.title ?? undefined,
            prompt: opts.message,
            modelMode: effectiveModelMode,
            permissionMode: effectivePermissionMode,
            resumeSubsessionId: opts.subsessionId,
            resumeSessionId: snap.nativeSessionId ?? undefined,
            worktreeBasePath: snap.worktreeBasePath ?? undefined,
            worktreeBranchName: snap.worktreeBranch ?? undefined,
            subsession: {
                parentSessionId: record.parentSessionId || this.sessionId,
                rootSessionId,
                depth: Math.max(1, record.depth || 1),
                ...(record.batchId ? { batchId: record.batchId } : {}),
            },
        });

        updatePeerDirectoryCache(accountKey, {
            upsert: [{
                sessionId: woken.sessionId,
                title: snap.title,
                flavor: snap.flavor,
                machineId: woken.machineId,
                host: snap.host,
                path: woken.directory,
                updatedAt: Date.now(),
                modelMode: effectiveModelMode ?? null,
                permissionMode: effectivePermissionMode,
                worktreeBranch: woken.worktreeBranchName ?? snap.worktreeBranch,
                worktreeBasePath: woken.worktreeBasePath ?? snap.worktreeBasePath,
                qoderBuild: snap.qoderBuild,
            }],
        });

        return {
            ok: true,
            accepted: true,
            sessionId: woken.sessionId,
            resumedFromSessionId: opts.subsessionId,
            wokeOfflineSession: true,
            note: `Woke offline subsession into new sessionId "${woken.sessionId}". Use "${woken.sessionId}" for subsequent read/send/stop/archive commands.`,
            ...(woken.initialMessage?.chainId ? { chainId: woken.initialMessage.chainId } : {}),
        };
    }

    private async archiveOfflineSessionMetadata(sessionId: string, archiveReason: string = 'Archived by parent session'): Promise<void> {
        const cipher = this.resolveOfflineSessionCipher(sessionId);
        if (!cipher) {
            return;
        }
        try {
            const response = await axios.get<{ metadata?: string; metadataVersion?: number }>(
                `${configuration.serverUrl}/v1/sessions/${encodeURIComponent(sessionId)}/metadata`,
                {
                    headers: { Authorization: `Bearer ${this.token}` },
                    timeout: 10_000,
                },
            );
            const rawEncoded = response.data?.metadata;
            const rawVersion = response.data?.metadataVersion;
            if (typeof rawEncoded !== 'string' || typeof rawVersion !== 'number') {
                return;
            }
            let encoded: string = rawEncoded;
            let expectedVersion: number = rawVersion;

            for (let attempt = 0; attempt < 2; attempt += 1) {
                const decrypted = decrypt(cipher.key, cipher.variant, decodeBase64(encoded));
                if (!decrypted || typeof decrypted !== 'object') {
                    return;
                }
                const current = decrypted as Metadata;
                if (current.lifecycleState === 'archived') {
                    return;
                }
                const updated: Metadata = {
                    ...current,
                    lifecycleState: 'archived',
                    lifecycleStateSince: Date.now(),
                    archivedBy: 'cli',
                    archiveReason,
                };
                const answer: any = await this.socket.timeout(10_000).emitWithAck('update-metadata', {
                    sid: sessionId,
                    expectedVersion,
                    metadata: encodeBase64(encrypt(cipher.key, cipher.variant, updated)),
                });
                if (answer?.result === 'success') {
                    return;
                }
                if (answer?.result === 'version-mismatch' && typeof answer.metadata === 'string' && typeof answer.version === 'number') {
                    encoded = answer.metadata;
                    expectedVersion = answer.version;
                    continue;
                }
                return;
            }
        } catch (error) {
            logger.debug(`[SESSION] Failed to persist archived metadata for offline session ${sessionId}:`, error);
        }
    }

    private async updateOfflineSessionCompletionDismissed(
        sessionId: string,
        opts?: { unread?: boolean },
    ): Promise<{
        sessionId: string;
        completionDismissedAt: number | null;
        unread: boolean;
        status: string;
    } | null> {
        try {
            const response = await axios.get<{
                metadata?: string;
                metadataVersion?: number;
                active?: boolean;
                agentState?: string | null;
            }>(
                `${configuration.serverUrl}/v1/sessions/${encodeURIComponent(sessionId)}/metadata`,
                {
                    headers: { Authorization: `Bearer ${this.token}` },
                    timeout: 10_000,
                },
            );
            if (response.data?.active === false && opts?.unread !== true) {
                return {
                    sessionId,
                    completionDismissedAt: null,
                    unread: false,
                    status: 'already_inactive',
                };
            }
            const cipher = this.resolveOfflineSessionCipher(sessionId);
            if (!cipher) {
                return null;
            }
            const rawEncoded = response.data?.metadata;
            const rawVersion = response.data?.metadataVersion;
            if (typeof rawEncoded !== 'string' || typeof rawVersion !== 'number') {
                return null;
            }
            const decryptedAgentState = typeof response.data?.agentState === 'string' && response.data.agentState
                ? (() => {
                    try {
                        const dec = decrypt(cipher.key, cipher.variant, decodeBase64(response.data.agentState));
                        return dec && typeof dec === 'object' ? (dec as AgentState) : null;
                    } catch {
                        return null;
                    }
                })()
                : null;
            const taskCompleted = decryptedAgentState?.taskCompleted ?? 0;

            let encoded: string = rawEncoded;
            let expectedVersion: number = rawVersion;

            for (let attempt = 0; attempt < 2; attempt += 1) {
                const decrypted = decrypt(cipher.key, cipher.variant, decodeBase64(encoded));
                if (!decrypted || typeof decrypted !== 'object') {
                    return null;
                }
                const current = decrypted as Metadata;
                if (current.peerAccess === 'private') {
                    const err = new Error('Target session is marked private and cannot be modified by other sessions.');
                    (err as any).code = 'session_private';
                    throw err;
                }
                const nextDismissedAt = opts?.unread === true
                    ? 0
                    : Math.max(Date.now(), taskCompleted, current.completionDismissedAt ?? 0);
                const updated: Metadata = {
                    ...current,
                    completionDismissedAt: nextDismissedAt,
                };
                const answer: any = await this.socket.timeout(10_000).emitWithAck('update-metadata', {
                    sid: sessionId,
                    expectedVersion,
                    metadata: encodeBase64(encrypt(cipher.key, cipher.variant, updated)),
                });
                if (answer?.result === 'success') {
                    return {
                        sessionId,
                        completionDismissedAt: nextDismissedAt,
                        unread: isSessionCompletionUnread({
                            active: response.data?.active ?? true,
                            lifecycleState: updated.lifecycleState,
                            taskCompleted,
                            completionDismissedAt: nextDismissedAt,
                        }),
                        status: opts?.unread === true ? 'marked_unread_offline' : 'marked_read_offline',
                    };
                }
                if (answer?.result === 'version-mismatch' && typeof answer.metadata === 'string' && typeof answer.version === 'number') {
                    encoded = answer.metadata;
                    expectedVersion = answer.version;
                    continue;
                }
                return null;
            }
            return null;
        } catch (error: any) {
            if (error?.code === 'session_private') {
                throw error;
            }
            if (error?.response?.status === 404) {
                const err = new Error(`Session "${sessionId}" was not found.`);
                (err as any).code = 'session_not_found';
                throw err;
            }
            return null;
        }
    }

    async peerMarkSessionRead(
        targetSessionId: string,
        opts?: { unread?: boolean; asParent?: boolean },
    ): Promise<{
        sessionId: string;
        completionDismissedAt: number | null;
        unread: boolean;
        status: string;
        deferredUntilTurnEnd?: boolean;
    }> {
        if (targetSessionId === this.sessionId) {
            const res = await this.setCompletionDismissed({
                unread: opts?.unread,
                deferCurrentTurn: opts?.unread !== true,
            });
            return {
                ...res,
                status: opts?.unread === true ? 'marked_unread' : 'marked_read',
            };
        }

        const accountKey = await this.loadOrchestratorKey();
        const sealedReq = sealPeerPayload({
            v: 1,
            purpose: 'session-peer-control',
            fromSessionId: this.sessionId,
            targetSessionId,
            ...(opts?.asParent ? { asParent: true } : {}),
            action: 'mark-read',
            ...(opts?.unread === true ? { unread: true } : {}),
            issuedAt: Date.now(),
        }, accountKey);

        try {
            const sealedRes = await this.callMachineRpc(`${targetSessionId}:${SESSION_PEER_CONTROL_RPC}`, sealedReq, 15_000);
            if (sealedRes && typeof sealedRes === 'object' && 'error' in (sealedRes as any) && !('sealed' in (sealedRes as any))) {
                const err = new Error(String((sealedRes as any).error || `Failed to update read state for session ${targetSessionId}`));
                (err as any).code = 'session_mark_read_failed';
                throw err;
            }
            const opened = openPeerPayload<
                | { ok: true; sessionId: string; action: 'mark-read'; completionDismissedAt: number; unread: boolean }
                | { ok: false; code?: string; error?: string }
            >(sealedRes, accountKey, { purpose: 'session-peer-response' });
            if (!opened.ok) {
                const err = new Error(opened.error || `Failed to update read state for session ${targetSessionId}`);
                (err as any).code = opened.code || 'session_mark_read_failed';
                throw err;
            }
            return {
                sessionId: opened.sessionId,
                completionDismissedAt: opened.completionDismissedAt,
                unread: opened.unread,
                status: opts?.unread === true ? 'marked_unread' : 'marked_read',
            };
        } catch (error: any) {
            const message = typeof error?.message === 'string' ? error.message : '';
            const isTargetOffline = message.includes('RPC method not available');
            if (!isTargetOffline) {
                throw error;
            }
            const offlineRes = await this.updateOfflineSessionCompletionDismissed(targetSessionId, opts);
            if (offlineRes) {
                return offlineRes;
            }
            const err = new Error(
                `Session "${targetSessionId}" is offline and its encryption key is not available on this machine; wake the session first or mark it read in the Happy app.`,
            );
            (err as any).code = 'session_offline';
            throw err;
        }
    }

    async peerMarkAllSessionsRead(opts?: {
        machineId?: string;
        includeSelf?: boolean;
    }): Promise<{
        all: true;
        updatedCount: number;
        updated: Array<{
            sessionId: string;
            completionDismissedAt: number | null;
            unread: boolean;
            status: string;
            deferredUntilTurnEnd?: boolean;
        }>;
        selfDeferredUntilTurnEnd?: boolean;
        failed?: Array<{ sessionId: string; error: string; code?: string }>;
    }> {
        const includeSelf = opts?.includeSelf ?? true;
        const machineFilterMatchesSelf = !opts?.machineId
            || !this.metadata?.machineId
            || this.metadata.machineId === opts.machineId;
        const shouldArmSelfTurnDismissal = includeSelf && this.thinking && machineFilterMatchesSelf;
        const listed = await this.peerListSessions({
            activeOnly: true,
            unreadOnly: true,
            machineId: opts?.machineId,
            includeSelf,
            limit: 200,
        });
        const targets = listed.sessions.map((s) => s.sessionId);
        if (shouldArmSelfTurnDismissal) {
            this.armPendingSelfTurnDismissal();
        }
        if (targets.length === 0) {
            return {
                all: true,
                updatedCount: 0,
                updated: [],
                ...(shouldArmSelfTurnDismissal ? { selfDeferredUntilTurnEnd: true } : {}),
            };
        }
        const updated: Array<{
            sessionId: string;
            completionDismissedAt: number | null;
            unread: boolean;
            status: string;
            deferredUntilTurnEnd?: boolean;
        }> = [];
        const failed: Array<{ sessionId: string; error: string; code?: string }> = [];
        const concurrency = 6;
        let cursor = 0;
        const worker = async () => {
            while (cursor < targets.length) {
                const sessionId = targets[cursor++];
                try {
                    const res = await this.peerMarkSessionRead(sessionId);
                    updated.push(res);
                } catch (error: any) {
                    failed.push({
                        sessionId,
                        error: error instanceof Error ? error.message : String(error),
                        ...(typeof error?.code === 'string' ? { code: error.code } : {}),
                    });
                }
            }
        };
        await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()));
        return {
            all: true,
            updatedCount: updated.length,
            updated,
            ...(shouldArmSelfTurnDismissal ? { selfDeferredUntilTurnEnd: true } : {}),
            ...(failed.length > 0 ? { failed } : {}),
        };
    }

    private async collectUnarchivedDescendantSubsessions(rootSessionId: string): Promise<Array<{
        id: string;
        parentSessionId: string;
        depth: number;
        active: boolean;
        status: string;
        isInProgress: boolean;
    }>> {
        const collected: Array<{
            id: string;
            parentSessionId: string;
            depth: number;
            active: boolean;
            status: string;
            isInProgress: boolean;
        }> = [];
        const visited = new Set<string>([rootSessionId]);
        let frontier: Array<{ id: string; relDepth: number }> = [{ id: rootSessionId, relDepth: 0 }];
        const maxHops = SUBSESSION_MAX_DEPTH + 1;

        while (frontier.length > 0) {
            const nextFrontier: Array<{ id: string; relDepth: number }> = [];
            const batch = await Promise.all(frontier.map(async (node) => {
                if (node.relDepth >= maxHops) {
                    return [];
                }
                const response = await axios.get(
                    `${configuration.serverUrl}/v1/subsessions`,
                    {
                        params: {
                            parentSessionId: node.id,
                            includeArchived: 'true',
                            limit: 200,
                        },
                        headers: { Authorization: `Bearer ${this.token}` },
                        timeout: 15_000,
                    },
                );
                const rows = Array.isArray(response.data?.data?.subsessions)
                    ? response.data.data.subsessions as Array<{
                        id: string;
                        parentSessionId?: string | null;
                        active?: boolean;
                        status?: string | null;
                    }>
                    : [];
                return rows.map((row) => ({ row, parentId: node.id, relDepth: node.relDepth + 1 }));
            }));

            for (const group of batch) {
                for (const { row, parentId, relDepth } of group) {
                    if (!row?.id || visited.has(row.id)) continue;
                    visited.add(row.id);
                    const status = typeof row.status === 'string' && row.status.trim()
                        ? row.status.trim()
                        : (row.active ? 'running' : 'stopped');
                    const active = Boolean(row.active);
                    if (status !== 'archived') {
                        const isInProgress = active && (status === 'running' || status === 'awaiting_approval');
                        collected.push({
                            id: row.id,
                            parentSessionId: row.parentSessionId || parentId,
                            depth: relDepth,
                            active,
                            status,
                            isInProgress,
                        });
                    }
                    // Continue BFS even through an archived middle node in case an unarchived descendant exists underneath
                    if (relDepth < maxHops) {
                        nextFrontier.push({ id: row.id, relDepth });
                    }
                }
            }
            frontier = nextFrontier;
        }

        // Deepest-first so cascade archives leaves before intermediate parents
        collected.sort((a, b) => b.depth - a.depth);
        return collected;
    }

    private async archiveWithSubsessionGuard(
        targetSessionId: string,
        opts: {
            policy?: 'default' | 'cascade' | 'parent-only';
            commandPrefix: 'happy subsession archive' | 'happy session archive';
            archiveTarget: () => Promise<{
                ok: true;
                sessionId: string;
                action: 'archive';
                status: string;
            }>;
        },
    ): Promise<{
        ok: true;
        sessionId: string;
        action: 'archive';
        status: string;
        archivedSubsessions?: Array<{ sessionId: string; status: string }>;
        failedSubsessions?: Array<{ sessionId: string; error: string; code?: string }>;
    }> {
        const policy = opts.policy ?? 'default';
        if (policy === 'parent-only') {
            return opts.archiveTarget();
        }

        const descendants = await this.collectUnarchivedDescendantSubsessions(targetSessionId);
        const activeDescendants = descendants.filter((d) => d.isInProgress);
        const settledDescendants = descendants.filter((d) => !d.isInProgress);

        // Atomic pre-check BEFORE mutating anything (neither settled descendants nor target):
        // if any descendant is currently running or awaiting approval, reject and ask caller to confirm.
        if (policy === 'default' && activeDescendants.length > 0) {
            const activeSummary = activeDescendants.map((d) => `${d.id} [${d.status}]`).join(', ');
            const settledSuffix = settledDescendants.length > 0
                ? ` (and ${settledDescendants.length} settled unarchived)`
                : '';
            const err = new Error(
                `Cannot archive "${targetSessionId}" because ${activeDescendants.length} descendant subsession(s) are still in progress (${activeSummary})${settledSuffix}. `
                + `No sessions were archived. Re-run with \`${opts.commandPrefix} ${targetSessionId} --cascade\` to stop and archive all descendant subsessions together, `
                + `or \`${opts.commandPrefix} ${targetSessionId} --parent-only\` to archive only "${targetSessionId}".`,
            );
            (err as any).code = 'has_active_subsessions';
            (err as any).details = {
                sessionId: targetSessionId,
                activeSubsessions: activeDescendants.map((d) => ({
                    sessionId: d.id,
                    parentSessionId: d.parentSessionId,
                    status: d.status,
                })),
                settledSubsessions: settledDescendants.map((d) => ({
                    sessionId: d.id,
                    parentSessionId: d.parentSessionId,
                    status: d.status,
                })),
                suggestedFlags: ['--cascade', '--parent-only'],
            };
            throw err;
        }

        const archivedSubsessions: Array<{ sessionId: string; status: string }> = [];
        const failedSubsessions: Array<{ sessionId: string; error: string; code?: string }> = [];

        if (descendants.length > 0) {
            // Archive level-by-level deepest-first so grandchildren settle before children
            const depths = [...new Set(descendants.map((d) => d.depth))].sort((a, b) => b - a);
            for (const depth of depths) {
                const levelNodes = descendants.filter((d) => d.depth === depth);
                const settled = await Promise.allSettled(
                    levelNodes.map((node) => this.subsessionControl(node.id, 'archive', { skipDescendantGuard: true })),
                );
                settled.forEach((entry, idx) => {
                    const node = levelNodes[idx];
                    if (entry.status === 'fulfilled') {
                        archivedSubsessions.push({
                            sessionId: entry.value.sessionId,
                            status: entry.value.status,
                        });
                    } else {
                        const reason = entry.reason;
                        failedSubsessions.push({
                            sessionId: node.id,
                            error: reason instanceof Error ? reason.message : String(reason),
                            ...(typeof reason?.code === 'string' ? { code: reason.code } : {}),
                        });
                    }
                });
            }
        }

        const targetResult = await opts.archiveTarget();
        return {
            ...targetResult,
            ...(archivedSubsessions.length > 0 ? { archivedSubsessions } : {}),
            ...(failedSubsessions.length > 0 ? { failedSubsessions } : {}),
        };
    }

    async peerSessionControl(
        targetSessionId: string,
        action: 'stop' | 'archive',
        opts?: {
            archivePolicy?: 'default' | 'cascade' | 'parent-only';
            skipDescendantGuard?: boolean;
        },
    ): Promise<{
        ok: true;
        sessionId: string;
        action: 'stop' | 'archive';
        status: string;
        archivedSubsessions?: Array<{ sessionId: string; status: string }>;
        failedSubsessions?: Array<{ sessionId: string; error: string; code?: string }>;
    }> {
        if (action === 'archive' && !opts?.skipDescendantGuard) {
            return this.archiveWithSubsessionGuard(targetSessionId, {
                policy: opts?.archivePolicy,
                commandPrefix: 'happy session archive',
                archiveTarget: () => this.peerSessionControl(targetSessionId, 'archive', { skipDescendantGuard: true }) as Promise<{
                    ok: true;
                    sessionId: string;
                    action: 'archive';
                    status: string;
                }>,
            });
        }

        if (targetSessionId === this.sessionId) {
            if (action === 'stop') {
                const err = new Error('Cannot stop the current session from within itself.');
                (err as any).code = 'self_call_not_allowed';
                throw err;
            }
            if (this.getSubsessionMetadata()) {
                this.subsessionTurnActive = false;
            }
            setTimeout(() => {
                void (async () => {
                    const killed = await this.rpcHandlerManager.invokeLocal('killSession').catch(() => false);
                    if (!killed) {
                        await stopDaemonSession(this.sessionId).catch(() => {});
                    }
                })();
            }, 250).unref();
            return {
                ok: true,
                sessionId: this.sessionId,
                action: 'archive',
                status: 'archiving',
            };
        }

        const accountKey = await this.loadOrchestratorKey();
        const sealedReq = sealPeerPayload({
            v: 1,
            purpose: 'session-peer-control',
            fromSessionId: this.sessionId,
            targetSessionId,
            action,
            scope: 'session',
            issuedAt: Date.now(),
        }, accountKey);

        try {
            const sealedRes = await this.callMachineRpc(`${targetSessionId}:${SESSION_PEER_CONTROL_RPC}`, sealedReq, 15_000);
            if (sealedRes && typeof sealedRes === 'object' && 'error' in (sealedRes as any) && !('sealed' in (sealedRes as any))) {
                const err = new Error(String((sealedRes as any).error || `Failed to ${action} session ${targetSessionId}`));
                (err as any).code = action === 'stop' ? 'session_stop_failed' : 'session_archive_failed';
                throw err;
            }
            const opened = openPeerPayload<
                | { ok: true; v?: number; purpose?: string; sessionId: string; action: 'stop' | 'archive'; status: string }
                | { ok: false; code?: string; error?: string }
            >(sealedRes, accountKey, { purpose: 'session-peer-response' });
            if (!opened.ok) {
                const err = new Error(opened.error || `Failed to ${action} session ${targetSessionId}`);
                (err as any).code = opened.code || (action === 'stop' ? 'session_stop_failed' : 'session_archive_failed');
                throw err;
            }
            if (action === 'archive') {
                // If target happens to be a subsession, keep server subsessionStatus='archived' in sync too.
                await axios.post(
                    `${configuration.serverUrl}/v1/subsessions/${encodeURIComponent(targetSessionId)}/archive`,
                    {},
                    { headers: { Authorization: `Bearer ${this.token}` }, timeout: 10_000 },
                ).catch(() => {});
            }
            const { v: _v, purpose: _purpose, ...cleanOpened } = opened;
            return cleanOpened;
        } catch (error: any) {
            const message = typeof error?.message === 'string' ? error.message : '';
            const isTargetOffline = message.includes('RPC method not available');
            if (!isTargetOffline) {
                throw error;
            }
            if (action === 'stop') {
                return {
                    ok: true,
                    sessionId: targetSessionId,
                    action: 'stop',
                    status: 'already_offline',
                };
            }
            try {
                await axios.post(
                    `${configuration.serverUrl}/v1/sessions/${encodeURIComponent(targetSessionId)}/end`,
                    {},
                    { headers: { Authorization: `Bearer ${this.token}` }, timeout: 15_000 },
                );
            } catch (endError: any) {
                if (endError?.response?.status === 404) {
                    const err = new Error(`Session "${targetSessionId}" was not found.`);
                    (err as any).code = 'session_not_found';
                    throw err;
                }
                throw endError;
            }
            await axios.post(
                `${configuration.serverUrl}/v1/subsessions/${encodeURIComponent(targetSessionId)}/archive`,
                {},
                { headers: { Authorization: `Bearer ${this.token}` }, timeout: 10_000 },
            ).catch(() => {});
            await this.archiveOfflineSessionMetadata(targetSessionId, 'Archived via CLI');
            return {
                ok: true,
                sessionId: targetSessionId,
                action: 'archive',
                status: 'archived_offline',
            };
        }
    }

    private async updateOfflineSessionMutedMetadata(sessionId: string, muted: boolean): Promise<boolean> {
        if (this.encryptionVariant !== 'legacy') {
            return false;
        }
        try {
            const response = await axios.get<{ metadata?: string; metadataVersion?: number }>(
                `${configuration.serverUrl}/v1/sessions/${encodeURIComponent(sessionId)}/metadata`,
                {
                    headers: { Authorization: `Bearer ${this.token}` },
                    timeout: 10_000,
                },
            );
            const rawEncoded = response.data?.metadata;
            const rawVersion = response.data?.metadataVersion;
            if (typeof rawEncoded !== 'string' || typeof rawVersion !== 'number') {
                return false;
            }
            let encoded: string = rawEncoded;
            let expectedVersion: number = rawVersion;

            for (let attempt = 0; attempt < 2; attempt += 1) {
                const decrypted = decrypt(this.encryptionKey, 'legacy', decodeBase64(encoded));
                if (!decrypted || typeof decrypted !== 'object') {
                    return false;
                }
                const current = decrypted as Metadata;
                const updated: Metadata = {
                    ...current,
                    notificationsMuted: muted,
                };
                const answer: any = await this.socket.timeout(10_000).emitWithAck('update-metadata', {
                    sid: sessionId,
                    expectedVersion,
                    metadata: encodeBase64(encrypt(this.encryptionKey, 'legacy', updated)),
                });
                if (answer?.result === 'success') {
                    return true;
                }
                if (answer?.result === 'version-mismatch' && typeof answer.metadata === 'string' && typeof answer.version === 'number') {
                    encoded = answer.metadata;
                    expectedVersion = answer.version;
                    continue;
                }
                return false;
            }
            return false;
        } catch (error) {
            logger.debug(`[API] Failed to update offline session mute metadata for ${sessionId}:`, error);
            return false;
        }
    }

    async peerSetNotificationsMuted(
        targetSessionId: string,
        muted: boolean,
        opts?: { asParent?: boolean },
    ): Promise<{
        sessionId: string;
        notificationsMuted: boolean;
    }> {
        if (targetSessionId === this.sessionId) {
            const notificationsMuted = await this.setNotificationsMuted(muted);
            return { sessionId: this.sessionId, notificationsMuted };
        }

        const accountKey = await this.loadOrchestratorKey();
        const sealedReq = sealPeerPayload({
            v: 1,
            purpose: 'session-peer-control',
            fromSessionId: this.sessionId,
            targetSessionId,
            ...(opts?.asParent ? { asParent: true } : {}),
            action: 'mute',
            muted,
            issuedAt: Date.now(),
        }, accountKey);

        try {
            const sealedRes = await this.callMachineRpc(`${targetSessionId}:${SESSION_PEER_CONTROL_RPC}`, sealedReq, 15_000);
            if (sealedRes && typeof sealedRes === 'object' && 'error' in (sealedRes as any) && !('sealed' in (sealedRes as any))) {
                const err = new Error(String((sealedRes as any).error || `Failed to update mute setting for session ${targetSessionId}`));
                (err as any).code = 'session_mute_failed';
                throw err;
            }
            const opened = openPeerPayload<
                | { ok: true; sessionId: string; action: 'mute'; notificationsMuted: boolean }
                | { ok: false; code?: string; error?: string }
            >(sealedRes, accountKey, { purpose: 'session-peer-response' });
            if (!opened.ok) {
                const err = new Error(opened.error || `Failed to update mute setting for session ${targetSessionId}`);
                (err as any).code = opened.code || 'session_mute_failed';
                throw err;
            }
            return {
                sessionId: opened.sessionId,
                notificationsMuted: opened.notificationsMuted,
            };
        } catch (error: any) {
            const message = typeof error?.message === 'string' ? error.message : '';
            const isTargetOffline = message.includes('RPC method not available');
            if (!isTargetOffline) {
                throw error;
            }
            const updatedOffline = await this.updateOfflineSessionMutedMetadata(targetSessionId, muted);
            if (updatedOffline) {
                return { sessionId: targetSessionId, notificationsMuted: muted };
            }
            const err = new Error(
                `Session "${targetSessionId}" is offline; toggle Do Not Disturb in the Happy app or wake the session first.`,
            );
            (err as any).code = 'session_offline';
            throw err;
        }
    }

    private async callSubsessionPeerControl<TResult extends Record<string, unknown>>(
        subsessionId: string,
        payload: Record<string, unknown>,
        opts: {
            defaultErrorCode: string;
            defaultErrorMessage: string;
            offlineMessage: string;
        },
    ): Promise<TResult> {
        const accountKey = await this.loadOrchestratorKey();
        const predecessorSessionId = process.env.HAPPY_FORKED_FROM_SESSION_ID?.trim() || undefined;
        const sealedReq = sealPeerPayload({
            v: 1,
            purpose: 'session-peer-control',
            fromSessionId: this.sessionId,
            ...(predecessorSessionId ? { predecessorSessionId } : {}),
            targetSessionId: subsessionId,
            issuedAt: Date.now(),
            ...payload,
        }, accountKey);

        try {
            const sealedRes = await this.callMachineRpc(`${subsessionId}:${SESSION_PEER_CONTROL_RPC}`, sealedReq, 15_000);
            if (sealedRes && typeof sealedRes === 'object' && 'error' in (sealedRes as any) && !('sealed' in (sealedRes as any))) {
                const err = new Error(String((sealedRes as any).error || opts.defaultErrorMessage));
                (err as any).code = opts.defaultErrorCode;
                throw err;
            }
            const opened = openPeerPayload<
                | ({ ok: true; v?: number; purpose?: string } & TResult)
                | { ok: false; code?: string; error?: string }
            >(sealedRes, accountKey, { purpose: 'session-peer-response' });
            if (!opened.ok) {
                const err = new Error(opened.error || opts.defaultErrorMessage);
                (err as any).code = opened.code || opts.defaultErrorCode;
                throw err;
            }
            const { ok: _ok, v: _v, purpose: _purpose, ...result } = opened;
            return result as unknown as TResult;
        } catch (error: any) {
            const message = typeof error?.message === 'string' ? error.message : '';
            if (message.includes('RPC method not available')) {
                const err = new Error(opts.offlineMessage);
                (err as any).code = 'session_offline';
                throw err;
            }
            throw error;
        }
    }

    async subsessionDecidePermission(
        subsessionId: string,
        opts: {
            decision: 'approved' | 'denied';
            requestId?: string;
            reason?: string;
        },
    ): Promise<{
        sessionId: string;
        action: 'permission-decision';
        requestId: string;
        tool: string;
        decision: 'approved' | 'denied';
    }> {
        return this.callSubsessionPeerControl(
            subsessionId,
            {
                action: 'permission-decision',
                decision: opts.decision,
                ...(opts.requestId?.trim() ? { requestId: opts.requestId.trim() } : {}),
                ...(opts.reason?.trim() ? { reason: opts.reason.trim() } : {}),
            },
            {
                defaultErrorCode: 'subsession_permission_failed',
                defaultErrorMessage: `Failed to ${opts.decision} permission on subsession ${subsessionId}`,
                offlineMessage: `Subsession "${subsessionId}" is offline and has no live permission request to resolve.`,
            },
        );
    }

    async subsessionSetPermissionMode(
        subsessionId: string,
        mode: string,
    ): Promise<{
        sessionId: string;
        action: 'permission-mode';
        permissionMode: PermissionMode;
    }> {
        const parsedTier = parseSubsessionPermissionModeOption(mode);
        if (!parsedTier) {
            const err = new Error('Missing permission mode; pass "default" or "yolo".');
            (err as any).code = 'invalid_permission_mode';
            throw err;
        }
        return this.callSubsessionPeerControl(
            subsessionId,
            {
                action: 'permission-mode',
                mode: parsedTier,
            },
            {
                defaultErrorCode: 'subsession_permission_mode_failed',
                defaultErrorMessage: `Failed to update permission mode on subsession ${subsessionId}`,
                offlineMessage: `Subsession "${subsessionId}" is offline; use \`happy subsession send ${subsessionId} --permission-mode ${parsedTier} --message "..."\` to resume it in that mode.`,
            },
        );
    }

    async subsessionControl(
        subsessionId: string,
        action: 'stop' | 'archive',
        opts?: {
            archivePolicy?: 'default' | 'cascade' | 'parent-only';
            skipDescendantGuard?: boolean;
        },
    ): Promise<{
        ok: true;
        sessionId: string;
        action: 'stop' | 'archive';
        status: string;
        archivedSubsessions?: Array<{ sessionId: string; status: string }>;
        failedSubsessions?: Array<{ sessionId: string; error: string; code?: string }>;
    }> {
        if (action === 'archive' && !opts?.skipDescendantGuard) {
            return this.archiveWithSubsessionGuard(subsessionId, {
                policy: opts?.archivePolicy,
                commandPrefix: 'happy subsession archive',
                archiveTarget: () => this.subsessionControl(subsessionId, 'archive', { skipDescendantGuard: true }) as Promise<{
                    ok: true;
                    sessionId: string;
                    action: 'archive';
                    status: string;
                }>,
            });
        }

        const accountKey = await this.loadOrchestratorKey();
        const sealedReq = sealPeerPayload({
            v: 1,
            purpose: 'session-peer-control',
            fromSessionId: this.sessionId,
            targetSessionId: subsessionId,
            action,
            issuedAt: Date.now(),
        }, accountKey);

        try {
            const sealedRes = await this.callMachineRpc(`${subsessionId}:${SESSION_PEER_CONTROL_RPC}`, sealedReq, 15_000);
            if (sealedRes && typeof sealedRes === 'object' && 'error' in (sealedRes as any) && !('sealed' in (sealedRes as any))) {
                const err = new Error(String((sealedRes as any).error || `Failed to ${action} subsession ${subsessionId}`));
                (err as any).code = 'subsession_control_failed';
                throw err;
            }
            const opened = openPeerPayload<
                | { ok: true; v?: number; purpose?: string; sessionId: string; action: 'stop' | 'archive'; status: string }
                | { ok: false; code?: string; error?: string }
            >(sealedRes, accountKey, { purpose: 'session-peer-response' });
            if (!opened.ok) {
                const err = new Error(opened.error || `Failed to ${action} subsession ${subsessionId}`);
                (err as any).code = opened.code || 'subsession_control_failed';
                throw err;
            }
            if (action === 'archive') {
                // Persist server-side subsessionStatus='archived' for online archives too so
                // dataKey list filtering and 409 subsession_archived wake guards stay consistent.
                await axios.post(
                    `${configuration.serverUrl}/v1/subsessions/${encodeURIComponent(subsessionId)}/archive`,
                    {},
                    { headers: { Authorization: `Bearer ${this.token}` }, timeout: 15_000 },
                ).catch((archiveError: any) => {
                    logger.debug(`[SUBSESSION] Failed to persist server archived status after online archive of ${subsessionId}:`, archiveError);
                });
            }
            const { v: _v, purpose: _purpose, ...cleanOpened } = opened;
            return cleanOpened;
        } catch (error: any) {
            const message = typeof error?.message === 'string' ? error.message : '';
            const isTargetOffline = message.includes('RPC method not available');
            if (!isTargetOffline) {
                throw error;
            }
            // Target subsession is genuinely offline (no RPC listener registered): finalize state on the server.
            if (action === 'stop') {
                await axios.post(
                    `${configuration.serverUrl}/v1/subsessions/${encodeURIComponent(subsessionId)}/report`,
                    { status: 'stopped' },
                    { headers: { Authorization: `Bearer ${this.token}` }, timeout: 15_000 },
                ).catch(() => {});
                return { ok: true, sessionId: subsessionId, action, status: 'stopped' };
            }
            await axios.post(
                `${configuration.serverUrl}/v1/subsessions/${encodeURIComponent(subsessionId)}/archive`,
                {},
                { headers: { Authorization: `Bearer ${this.token}` }, timeout: 15_000 },
            ).catch((archiveError: any) => {
                if (archiveError?.response?.data?.error === 'subsession_not_found') {
                    const err = new Error(archiveError?.response?.data?.message || `Subsession ${subsessionId} was not found`);
                    (err as any).code = 'not_a_subsession';
                    throw err;
                }
            });
            await this.archiveOfflineSessionMetadata(subsessionId);
            return { ok: true, sessionId: subsessionId, action, status: 'archived_offline' };
        }
    }

    getEncryptionKeyBase64(): string | undefined {
        return this.encryptionVariant === 'dataKey' ? encodeBase64(this.encryptionKey) : undefined;
    }

    /**
     * Records a provider-native thread ID (e.g. Gemini ACP sessionId not stored in metadata)
     * into the durable local resume snapshot for in-place revival.
     */
    recordNativeSessionId(nativeSessionId: string): void {
        const trimmed = nativeSessionId.trim();
        if (!trimmed) return;
        this.lastObservedNativeSessionId = trimmed;
        if (this.metadata) {
            this.persistResumeSnapshot(this.metadata);
        }
    }

    private persistResumeSnapshot(metadata: Metadata | null): void {
        if (!metadata) return;
        recordPersistentResumeSnapshot({
            sessionId: this.sessionId,
            sessionTag: this.sessionTag,
            encryptionKeyBase64: this.getEncryptionKeyBase64(),
            metadata,
            nativeSessionId: this.lastObservedNativeSessionId,
            permissionMode: this.lastObservedPermissionMode ?? undefined,
        });
    }

    async requestHibernate(machineId: string): Promise<{ ok: boolean; reason?: string }> {
        if (!this.socket.connected) {
            return { ok: false, reason: 'not_connected' };
        }
        try {
            // Flush pending outbox before requesting hibernation so server sees a clean state.
            await this.sendSync.invalidateAndAwait();
            const response = await this.socket
                .timeout(10_000)
                .emitWithAck('session-hibernate', {
                    sid: this.sessionId,
                    machineId,
                    time: Date.now(),
                }) as { ok?: boolean; reason?: string } | undefined;
            if (response?.ok) {
                return { ok: true };
            }
            return { ok: false, reason: response?.reason || 'rejected' };
        } catch (error) {
            logger.debug('[API] requestHibernate failed:', error);
            return { ok: false, reason: error instanceof Error ? error.message : 'error' };
        }
    }

    async close() {
        logger.debug('[API] socket.close() called');
        if (this.subsessionTurnActive) {
            this.reportSubsessionOutcome('stopped');
        }
        for (const [requestId, pending] of this.pendingCrossMachineApprovals) {
            this.pendingCrossMachineApprovals.delete(requestId);
            pending.resolve({ approved: false, decision: 'canceled', reason: 'session_closed' });
        }
        this.releaseHeldText(false);
        // Drain pending outbox through sendSync (serialized — avoids concurrent
        // flushOutbox() calls that could splice the wrong messages).
        try {
            await this.sendSync.invalidateAndAwait();
        } catch (error) {
            logger.debug('[API] close: final outbox flush failed:', error);
        }
        await this.finalizePendingTurnNoticeAnchor();
        this.sendSync.stop();
        this.socket.close();
    }
}
