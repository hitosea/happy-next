/**
 * WebSocket client for machine/daemon communication with Happy server
 * Similar to ApiSessionClient but for machine-scoped connections
 */

import { io, Socket } from 'socket.io-client';
import { logger } from '@/ui/logger';
import {
    deleteHibernatedSessionSnapshot,
    WAKE_ENCRYPTION_KEY_ENV,
    WAKE_IN_PLACE_ENV,
    WAKE_SESSION_TAG_ENV,
} from '@/daemon/hibernatedSessions';
import { configuration } from '@/configuration';
import { isDebug } from '@/utils/env';
import { MachineMetadata, DaemonState, Machine, Update, UpdateMachineBody } from './types';
import { registerCommonHandlers, SpawnSessionOptions, SpawnSessionResult } from '../modules/common/registerCommonHandlers';
import {
    EMULATOR_PEER_CONTROL_RPC,
    openPeerPayload,
    sealPeerPayload,
    SESSION_PEER_SPAWN_RPC,
    type PeerSpawnRequestPayload,
} from '@/cli/sessionPeer';
import { registerTerminalHandlers } from '../modules/terminal/registerTerminalHandlers';
import type { TerminalManager } from '../modules/terminal/terminalManager';
import {
    isModelListingAgent,
    type ModelListingAgent,
    searchMessagesRequestSchema,
    userPromptText,
    type TerminalFrame,
    TERMINAL_RTC_SIGNAL_EVENT,
    TerminalRtcDaemonSignalSchema,
    type TerminalRtcDaemonSignal,
    ScheduledTaskDispatchPayloadSchema,
    ScheduledTaskCancelPayloadSchema,
    type ScheduledTaskDispatchPayload,
    type ScheduledTaskCancelPayload,
    PROJECT_CONFIG_INSPECT_RPC,
    PROJECT_CONFIG_MUTATE_RPC,
    ProjectConfigInspectRequestSchema,
    ProjectConfigMutateRequestSchema,
    EMULATOR_CONTROL_RPC,
    EMULATOR_FRAME_EVENT,
    EMULATOR_INPUT_EVENT,
    EMULATOR_RTC_SIGNAL_EVENT,
    EMULATOR_STREAM_DEMAND_EVENT,
    EmulatorControlResponseSchema,
    EmulatorDaemonInputSchema,
    EmulatorRtcDaemonSignalSchema,
    EmulatorStreamDemandSchema,
    EmulatorStreamInputEventSchema,
    type EmulatorControlRequest,
    type EmulatorControlResponse,
    type EmulatorDaemonInput,
    type EmulatorEncryptedFrame,
    type EmulatorRelayedFrame,
    type EmulatorRtcDaemonSignal,
    type EmulatorStreamDemand,
    type EmulatorStreamInputEvent,
    COMPUTER_RPC_METHOD,
    COMPUTER_PEER_RPC_METHOD,
    COMPUTER_PEER_PURPOSE,
    COMPUTER_FRAME_EVENT,
    COMPUTER_INPUT_EVENT,
    COMPUTER_RTC_SIGNAL_EVENT,
    COMPUTER_STREAM_DEMAND_EVENT,
    ComputerControlResponseSchema,
    ComputerDaemonInputSchema,
    ComputerRtcDaemonSignalSchema,
    ComputerStreamDemandSchema,
    ComputerStreamInputEventSchema,
    type ComputerControlRequest,
    type ComputerControlResponse,
    type ComputerDaemonInput,
    type ComputerEncryptedFrame,
    type ComputerRelayedFrame,
    type ComputerRtcDaemonSignal,
    type ComputerStreamDemand,
    type ComputerStreamInputEvent,
} from 'happy-wire';
import type { EmulatorOutboundStreamPacket } from '@/emulator/streamBridge';
import type { ComputerOutboundStreamPacket } from '@/computer/streamBridge';
import { searchMessageArchive } from '../modules/common/messageArchive';
import { listClaudeSessionsFromIndex, getClaudeSessionPreview, findClaudeProjectId, readAllClaudeSessionUserMessages, saveClaudeSessionCacheStats } from '@/claude/utils/claudeSessionIndex';
import { forkAndTruncateSession, forkSession } from '@/claude/utils/claudeSessionFork';
import { readGeminiSessionLog, listGeminiSessions, getGeminiSessionPreview, saveGeminiSessionCacheStats } from '@/gemini/utils/sessionReader';
import { forkGeminiSession, forkAndTruncateGeminiSession } from '@/gemini/utils/sessionFork';
import { QODER_SLUGS, parseQoderBuild, qoderBuildOf, resolveQoderCommand, type QoderBuild } from '@/qoder/constants';
import { forkQoderSession } from '@/qoder/sessions';
import { listAgentModels } from '@/agentModels/listAgentModels';
import { forkAntigravitySession, listAntigravitySessions, readAntigravitySessionUserMessages } from '@/antigravity/sessions';
import { getAntigravitySessionPreview } from '@/antigravity/transcript';
import { forkDeepSeekSession, readDeepSeekSessionUserMessages } from '@/deepseek/sessions';
import { listDeepSeekSessions, saveDeepSeekSessionCacheStats } from '@/deepseek/sessionIndex';
import { deepSeekPreviewMessages, readDeepSeekTranscript } from '@/deepseek/transcript';
import { duplicateQoderSession, qoderTranscriptStore, readAllQoderSessionUserMessages } from '@/qoder/transcripts';
import { fetchLatestQoderModelDescriptions, readCachedQoderModelDescriptions } from '@/qoder/modelTexts';
import { findCodexSessionFile, readAllCodexSessionUserMessages, listCodexSessions, getCodexSessionPreview, saveCodexSessionCacheStats } from '@/codex/utils/codexSessionReader';
import { forkCodexSession, forkAndTruncateCodexSession } from '@/codex/utils/codexSessionFork';
import { executeSessionArchive, restoreCodexSession } from '@/daemon/executeSessionArchive';
import { pickLatestNativeSessionId, readSessionBinding } from '@/daemon/sessionBinding';
import { createScheduledWorktree } from '@/daemon/scheduledTaskExecutor';
import { buildSubsessionEnvVars, INITIAL_MODEL_MODE_ENV, INITIAL_NOTIFICATIONS_MUTED_ENV, INITIAL_PERMISSION_MODE_ENV } from '@/cli/subsession';
import type { CheckResult, CliUpdatePreflight, UpdateNowResult } from '@/daemon/cliUpdater';
import type { AgentCliUpdateResult } from '@/daemon/agentCliUpdater';
import type { AgentCliStatus } from '@/api/types';
import { discoverCapabilities, type DiscoverCapabilitiesAgent } from '@/daemon/discoverCapabilities';
import { inspectProjectConfig, mutateProjectConfig } from '@/daemon/projectConfig';
import { remoteShell } from '@/daemon/orchestratorShell';
import { type OrchestratorShellDispatchPayload, type OrchestratorTransferDispatchPayload, type OrchestratorTransferSourceParams } from '@/orchestrator/common';
import { AsyncLock } from '@/utils/lock';
import { SessionCache, matchFields, type SessionCacheRuntimeStats } from '@/cache/SessionCache';
import { encodeBase64, decodeBase64, encrypt, decrypt } from './encryption';
import { backoff } from '@/utils/time';
import { RpcHandlerManager } from './rpc/RpcHandlerManager';
import { exec, execSync, execFileSync } from 'node:child_process';
import { hostname, homedir } from 'node:os';
import { promisify } from 'node:util';
import { existsSync, readdirSync, rmdirSync } from 'node:fs';
import { paginateSessionUserMessages, resolveSessionUserMessage, type SessionUserMessage } from '@/utils/sessionUserMessages';
import type { UsageSyncRunResult } from '@/usage/syncer';

const execAsync = promisify(exec);
const EMULATOR_STREAM_HIGH_WATER_BYTES = 1024 * 1024;
const REMOTE_EMULATOR_CONTEXT_TIMEOUT_MS = 15_000;
const COMPUTER_STREAM_HIGH_WATER_BYTES = 1024 * 1024;
const REMOTE_COMPUTER_CONTEXT_TIMEOUT_MS = 15_000;

export interface OrchestratorContextMachine {
    machineId: string;
    name?: string;
    host?: string;
    hostname?: string;
    active?: boolean;
    online?: boolean;
    platform?: string;
}

export type ResolveRemoteEmulatorMachineResult =
    | { ok: true; target: OrchestratorContextMachine; isSelf: boolean }
    | { ok: false; code: 'invalid_request' | 'device_not_found' | 'unavailable'; error: string };

function formatMachineCandidate(machine: OrchestratorContextMachine): string {
    const label = machine.name?.trim() || machine.hostname?.trim() || machine.host?.trim();
    const base = label ? `${label} (${machine.machineId})` : machine.machineId;
    const isOffline = machine.active === false || machine.online === false;
    return isOffline ? `${base} [offline]` : base;
}

/**
 * Resolves a `--machine` reference against `/v1/orchestrator/context` machine entries:
 * exact `machineId` first, then case-insensitive exact match on `name` / `hostname` / `host`.
 */
export function resolveRemoteEmulatorMachine(
    targetMachineRef: string,
    machines: readonly OrchestratorContextMachine[],
    selfMachineId: string,
): ResolveRemoteEmulatorMachineResult {
    const ref = targetMachineRef.trim();
    const refLower = ref.toLowerCase();

    const exactIdMatch = machines.find((m) => m.machineId === ref);
    let matches: OrchestratorContextMachine[];
    if (exactIdMatch) {
        matches = [exactIdMatch];
    } else {
        matches = machines.filter((m) => {
            const names = [m.name, m.hostname, m.host]
                .map((value) => value?.trim().toLowerCase())
                .filter((value): value is string => Boolean(value));
            return names.includes(refLower);
        });
    }

    if (matches.length > 1) {
        const candidates = matches.map((m) => `${m.name?.trim() || m.hostname?.trim() || m.host?.trim() || m.machineId} (${m.machineId})`).join(', ');
        return {
            ok: false,
            code: 'invalid_request',
            error: `Multiple machines match "${ref}": ${candidates}. Please specify the exact machineId.`,
        };
    }

    if (matches.length === 0) {
        const available = machines.map(formatMachineCandidate).join(', ');
        return {
            ok: false,
            code: 'device_not_found',
            error: available
                ? `Machine "${ref}" not found. Available machines: ${available}.`
                : `Machine "${ref}" not found. No machines are registered on this account.`,
        };
    }

    const target = matches[0];
    if (target.machineId === selfMachineId) {
        return { ok: true, target, isSelf: true };
    }

    if (target.active === false || target.online === false) {
        const label = target.name?.trim() || target.hostname?.trim() || target.host?.trim() || target.machineId;
        return {
            ok: false,
            code: 'unavailable',
            error: `Target machine "${label}" (${target.machineId}) is currently offline.`,
        };
    }

    return { ok: true, target, isSelf: false };
}

export const resolveRemoteComputerMachine = resolveRemoteEmulatorMachine;

function defaultRemoteComputerTimeoutMs(request: ComputerControlRequest): number {
    switch (request.action) {
        case 'wait':
            return Math.min(130_000, Math.max(10_000, (request.params.timeoutMs ?? 10_000) + 5_000));
        case 'batch':
            return Math.min(130_000, Math.max(15_000, (request.params.timeoutMs ?? 60_000) + 10_000));
        case 'screenshot':
            return 60_000;
        case 'get-app-state':
        case 'capabilities':
        case 'doctor':
        case 'list-apps':
        case 'list-windows':
        case 'launch-app':
            return 30_000;
        default:
            return 30_000;
    }
}

function defaultRemoteEmulatorTimeoutMs(request: EmulatorControlRequest): number {
    switch (request.action) {
        case 'attach':
        case 'start':
            return Math.max(180_000, (request.params.waitForReadyMs ?? 120_000) + 30_000);
        case 'exec':
            return Math.max(45_000, (request.params.timeoutMs ?? 30_000) + 15_000);
        case 'app':
        case 'shutdown':
        case 'screenshot':
        case 'logs':
            return 60_000;
        default:
            return 30_000;
    }
}

// Prints `<provider>:true` for each agent CLI installed. Qoder's installer puts qodercli (or the
// China build qoderclicn) in ~/.local/bin, which the daemon's PATH may lack.
const PROVIDER_DETECTION_COMMAND =
    '(command -v claude >/dev/null 2>&1 && echo "claude:true"); ' +
    '(command -v codex >/dev/null 2>&1 && echo "codex:true"); ' +
    '(command -v gemini >/dev/null 2>&1 && echo "gemini:true"); ' +
    // Antigravity's installer puts agy in ~/.local/bin too
    '((command -v agy || test -x ~/.local/bin/agy) >/dev/null 2>&1 && echo "antigravity:true"); ' +
    // DeepSeek Harness (`dsh`) is often installed under ~/.local/bin without sudo
    '((command -v dsh || test -x ~/.local/bin/dsh) >/dev/null 2>&1 && echo "deepseek:true"); ' +
    // Qoder (qodercli) and Qoder CN (qoderclicn) are separate providers; their installers use ~/.local/bin
    '((command -v qodercli || test -x ~/.local/bin/qodercli) >/dev/null 2>&1 && echo "qoder:true"); ' +
    '((command -v qoderclicn || test -x ~/.local/bin/qoderclicn) >/dev/null 2>&1 && echo "qodercn:true"); ' +
    'true';

function createSessionCacheStatsReporter(
    saveStats: (stats: SessionCacheRuntimeStats) => Promise<void>,
    label: string
): (stats: SessionCacheRuntimeStats) => void {
    let pendingStats: SessionCacheRuntimeStats | null = null;
    let flushPromise: Promise<void> | null = null;
    let flushTimer: NodeJS.Timeout | null = null;

    const flush = async (): Promise<void> => {
        if (flushPromise || !pendingStats) {
            return;
        }

        const stats = pendingStats;
        pendingStats = null;
        flushPromise = saveStats(stats).catch((error) => {
            logger.debug(`[API MACHINE] Failed to persist ${label} session cache stats`, error);
        }).then(() => {
            flushPromise = null;
        });

        await flushPromise;
        if (pendingStats) {
            await flush();
        }
    };

    const scheduleFlush = (): void => {
        if (flushTimer) {
            return;
        }

        flushTimer = setTimeout(() => {
            flushTimer = null;
            void flush();
        }, 100);
    };

    return (stats: SessionCacheRuntimeStats) => {
        pendingStats = stats;
        scheduleFlush();
    };
}

interface ServerToDaemonEvents {
    update: (data: Update) => void;
    'rpc-request': (data: { method: string, params: string }, callback: (response: string) => void) => void;
    'rpc-registered': (data: { method: string }) => void;
    'rpc-unregistered': (data: { method: string }) => void;
    'rpc-error': (data: { type: string, error: string }) => void;
    auth: (data: { success: boolean, user: string }) => void;
    error: (data: { message: string }) => void;
    [EMULATOR_STREAM_DEMAND_EVENT]: (data: EmulatorStreamDemand) => void;
    [EMULATOR_INPUT_EVENT]: (data: EmulatorDaemonInput) => void;
    [EMULATOR_RTC_SIGNAL_EVENT]: (data: EmulatorRtcDaemonSignal) => void;
    [COMPUTER_STREAM_DEMAND_EVENT]: (data: ComputerStreamDemand) => void;
    [COMPUTER_INPUT_EVENT]: (data: ComputerDaemonInput) => void;
    [COMPUTER_RTC_SIGNAL_EVENT]: (data: ComputerRtcDaemonSignal) => void;
    [TERMINAL_RTC_SIGNAL_EVENT]: (data: TerminalRtcDaemonSignal) => void;
    'wake-hibernated-session': (
        data: { sessionId?: string },
        callback?: (res: { ok: boolean; reason?: string; error?: string }) => void
    ) => void;
    'delete-hibernated-snapshot': (data: { sessionId?: string }) => void;
}

interface DaemonToServerEvents {
    'machine-alive': (data: {
        machineId: string;
        time: number;
    }) => void;

    'machine-update-metadata': (data: {
        machineId: string;
        metadata: string; // Encrypted MachineMetadata
        expectedVersion: number
    }, cb: (answer: {
        result: 'error'
    } | {
        result: 'version-mismatch'
        version: number,
        metadata: string
    } | {
        result: 'success',
        version: number,
        metadata: string
    }) => void) => void;

    'machine-update-state': (data: {
        machineId: string;
        daemonState: string; // Encrypted DaemonState
        expectedVersion: number
    }, cb: (answer: {
        result: 'error'
    } | {
        result: 'version-mismatch'
        version: number,
        daemonState: string
    } | {
        result: 'success',
        version: number,
        daemonState: string
    }) => void) => void;

    'rpc-register': (data: { method: string }) => void;
    'rpc-unregister': (data: { method: string }) => void;
    'rpc-call': (data: { method: string, params: any }, callback: (response: {
        ok: boolean
        result?: any
        error?: string
    }) => void) => void;
    'terminal-frame': (data: TerminalFrame) => void;
    [EMULATOR_FRAME_EVENT]: (data: EmulatorEncryptedFrame) => void;
    [EMULATOR_RTC_SIGNAL_EVENT]: (data: EmulatorRtcDaemonSignal) => void;
    [COMPUTER_FRAME_EVENT]: (data: ComputerEncryptedFrame) => void;
    [COMPUTER_RTC_SIGNAL_EVENT]: (data: ComputerRtcDaemonSignal) => void;
    [TERMINAL_RTC_SIGNAL_EVENT]: (data: TerminalRtcDaemonSignal) => void;
}

function createQoderSessionCache(build: QoderBuild) {
    return new SessionCache({
        loader: () => listClaudeSessionsFromIndex(qoderTranscriptStore(build)),
        staleTTL: 30_000,
        matchFn: (s, q) => matchFields(q, [s.sessionId, s.title, s.originalPath]),
        onStatsChanged: createSessionCacheStatsReporter((stats) => saveClaudeSessionCacheStats(stats, qoderTranscriptStore(build)), QODER_SLUGS[build]),
    });
}

/** The build a `qoder-*` request names; one without (an older app) means the build Happy starts by default. */
function requestedQoderBuild(params: { build?: unknown } | null | undefined): QoderBuild {
    return parseQoderBuild(params?.build) ?? qoderBuildOf(resolveQoderCommand());
}

type MachineRpcHandlers = {
    spawnSession: (options: SpawnSessionOptions) => Promise<SpawnSessionResult>;
    stopSession: (sessionId: string) => boolean;
    requestShutdown: () => void;
    orchestratorCancel: (params: {
        executionId: string;
        runId: string;
        taskId: string;
        dispatchToken: string;
    }) => Promise<{
        accepted: boolean;
        notFound?: boolean;
    }>;
    /** Absent when remote shell is turned off: the handler is then not registered at all */
    orchestratorShellDispatch?: (params: OrchestratorShellDispatchPayload) => Promise<{
        accepted: boolean;
        duplicate?: boolean;
    }>;
    /**
     * Receiving files for a transfer (`dispatch`) and serving them to another machine's
     * (`serveSource`). Absent when remote shell is turned off, like `orchestratorShellDispatch`.
     */
    orchestratorTransfer?: {
        dispatch: (params: OrchestratorTransferDispatchPayload) => Promise<{
            accepted: boolean;
            duplicate?: boolean;
        }>;
        serveSource: (params: OrchestratorTransferSourceParams) => Promise<unknown>;
    };
    /** Called on every connect, to let the server fail the executions this daemon has lost */
    orchestratorReconcile: () => Promise<void>;
    scheduledTaskDispatch?: (params: ScheduledTaskDispatchPayload) => Promise<{ accepted: boolean; duplicate?: boolean }>;
    scheduledTaskCancel?: (params: ScheduledTaskCancelPayload) => Promise<{ accepted: boolean; notFound?: boolean }>;
    /** Install the latest CLI now (the daemon then restarts on it by itself) */
    updateCli: () => Promise<UpdateNowResult>;
    /** Loads the account-wide symmetric key for opening cross-session peer RPCs */
    loadAccountKey?: () => Promise<Uint8Array>;
    /** Look up the latest CLI, and the installed agent CLIs, unless the last lookup is at most `maxAgeMs` old */
    checkCliUpdate: (maxAgeMs: number) => Promise<CheckResult & { agentClis: AgentCliStatus[] }>;
    /** Update one agent's CLI now, or with no agent every agent CLI with a newer version */
    updateAgentCli: (agent?: string) => Promise<AgentCliUpdateResult>;
    /** What installing the latest CLI involves, shown before the app asks for it */
    cliUpdatePreflight: () => Promise<CliUpdatePreflight>;
    /** Scan local agent logs and push changed hourly usage buckets to the server */
    syncUsageNow?: () => Promise<UsageSyncRunResult>;
    /** Project-scoped mobile emulator control (Android + iOS) */
    emulatorControl?: (params: unknown) => Promise<EmulatorControlResponse>;
    /** Viewer demand updates (`emulator-stream-demand`) for live emulator streaming */
    emulatorStreamDemand?: (demand: EmulatorStreamDemand) => void;
    /** Fast one-way decrypted emulator stream input events (`emulator-input`) */
    emulatorStreamInput?: (deviceId: string, event: EmulatorStreamInputEvent) => Promise<void> | void;
    /** Invoked on socket disconnect so active emulator streams pause cleanly */
    emulatorStreamDisconnect?: () => void;
    /** WebRTC DataChannel signaling (`emulator-rtc-signal`) for P2P direct emulator streaming */
    emulatorRtcSignal?: (signal: EmulatorRtcDaemonSignal) => void | Promise<void>;
    /** Desktop computer control (accessibility snapshots + input actions) */
    computerControl?: (params: unknown, options?: { source?: 'local' | 'peer' }) => Promise<ComputerControlResponse>;
    /** Viewer demand updates (`computer-stream-demand`) for live desktop streaming */
    computerStreamDemand?: (demand: ComputerStreamDemand) => void;
    /** Fast one-way decrypted computer stream input events (`computer-input`) */
    computerStreamInput?: (targetKey: string, event: ComputerStreamInputEvent) => Promise<void> | void;
    /** Invoked on socket disconnect so active desktop streams pause cleanly */
    computerStreamDisconnect?: () => void;
    /** WebRTC DataChannel signaling (`computer-rtc-signal`) for P2P direct desktop streaming */
    computerRtcSignal?: (signal: ComputerRtcDaemonSignal) => void | Promise<void>;
    /** WebRTC DataChannel signaling (`terminal-rtc-signal`) for P2P direct terminal sessions */
    terminalRtcSignal?: (signal: TerminalRtcDaemonSignal) => void | Promise<void>;
}

export class ApiMachineClient {
    private socket!: Socket<ServerToDaemonEvents, DaemonToServerEvents>;
    private keepAliveInterval: NodeJS.Timeout | null = null;
    private rpcHandlerManager: RpcHandlerManager;
    private terminalManager: TerminalManager;
    /** Taps on the terminal frame stream, besides the server: the loopback socket. */
    private terminalFrameListeners = new Set<(frame: TerminalFrame) => void>();

    private claudeCache = new SessionCache({
        loader: listClaudeSessionsFromIndex,
        staleTTL: 30_000,
        matchFn: (s, q) => matchFields(q, [s.sessionId, s.title, s.projectId]),
        onStatsChanged: createSessionCacheStatsReporter(saveClaudeSessionCacheStats, 'claude'),
    });

    private geminiCache = new SessionCache({
        loader: listGeminiSessions,
        staleTTL: 30_000,
        matchFn: (s, q) => matchFields(q, [s.sessionId, s.title]),
        onStatsChanged: createSessionCacheStatsReporter(saveGeminiSessionCacheStats, 'gemini'),
    });

    private codexCache = new SessionCache({
        loader: listCodexSessions,
        staleTTL: 30_000,
        matchFn: (s, q) => matchFields(q, [s.sessionId, s.title]),
        onStatsChanged: createSessionCacheStatsReporter(saveCodexSessionCacheStats, 'codex'),
    });

    private antigravityCache = new SessionCache({
        loader: listAntigravitySessions,
        staleTTL: 30_000,
        matchFn: (s, q) => matchFields(q, [s.sessionId, s.title, s.originalPath]),
    });

    private deepseekCache = new SessionCache({
        loader: listDeepSeekSessions,
        staleTTL: 30_000,
        matchFn: (s, q) => matchFields(q, [s.sessionId, s.title, s.originalPath]),
        onStatsChanged: createSessionCacheStatsReporter(saveDeepSeekSessionCacheStats, 'deepseek'),
    });

    // Qoder and Qoder CN keep their conversations apart, so the app lists each on its own tab
    private qoderCaches = { intl: createQoderSessionCache('intl'), cn: createQoderSessionCache('cn') };

    private codexArchiveLock = new AsyncLock();

    private orchestratorReconcile: (() => Promise<void>) | null = null;
    private loadAccountKeyHandler: (() => Promise<Uint8Array>) | null = null;
    private emulatorControlHandler: ((params: unknown) => Promise<EmulatorControlResponse>) | null = null;
    private emulatorStreamDemandHandler: ((demand: EmulatorStreamDemand) => void) | null = null;
    private emulatorStreamInputHandler:
        | ((deviceId: string, event: EmulatorStreamInputEvent) => Promise<void> | void)
        | null = null;
    private emulatorStreamDisconnectHandler: (() => void) | null = null;
    private emulatorRtcSignalHandler:
        | ((signal: EmulatorRtcDaemonSignal) => void | Promise<void>)
        | null = null;
    private computerControlHandler:
        | ((params: unknown, options?: { source?: 'local' | 'peer' }) => Promise<ComputerControlResponse>)
        | null = null;
    private computerStreamDemandHandler: ((demand: ComputerStreamDemand) => void) | null = null;
    private computerStreamInputHandler:
        | ((targetKey: string, event: ComputerStreamInputEvent) => Promise<void> | void)
        | null = null;
    private computerStreamDisconnectHandler: (() => void) | null = null;
    private computerRtcSignalHandler:
        | ((signal: ComputerRtcDaemonSignal) => void | Promise<void>)
        | null = null;
    private terminalRtcSignalHandler:
        | ((signal: TerminalRtcDaemonSignal) => void | Promise<void>)
        | null = null;

    constructor(
        private token: string,
        private machine: Machine
    ) {
        // Initialize RPC handler manager
        this.rpcHandlerManager = new RpcHandlerManager({
            scopePrefix: this.machine.id,
            encryptionKey: this.machine.encryptionKey,
            encryptionVariant: this.machine.encryptionVariant,
            logger: (msg, data) => logger.debug(msg, data)
        });

        registerCommonHandlers(this.rpcHandlerManager, '/');

        // Terminal output goes out on its own event rather than rpc-call: the
        // RPC path answers every call with a round trip, which a stream of
        // frames cannot afford. The payload stays encrypted with the machine
        // key, so the relay server only ever forwards opaque bytes.
        this.terminalManager = registerTerminalHandlers(this.rpcHandlerManager, {
            machineId: this.machine.id,
            encryptionKey: this.machine.encryptionKey,
            encryptionVariant: this.machine.encryptionVariant,
            // One frame, one revision, every path: a client that switches between
            // the server and loopback mid-stream must see a single sequence.
            sendFrame: (frame) => {
                for (const listener of this.terminalFrameListeners) {
                    listener(frame);
                }
                if (!this.socket?.connected) {
                    return;
                }
                this.socket.emit('terminal-frame', frame);
            }
        });

        // WHY: metadata is E2E-encrypted, so the orchestrator server cannot
        // read displayName itself; the daemon exposes it here to let other
        // clients resolve this machine by a user-readable name.
        this.rpcHandlerManager.registerHandler('machine-identity', async () => {
            const { displayName, host, platform } = this.machine.metadata;
            const trimmed = displayName?.trim();
            // The shell tells the orchestrator which syntax this machine's shell tasks take
            return { name: trimmed || host || undefined, platform, shell: remoteShell.name };
        });

        // Which agent CLIs this machine has and its OS hostname, which the server asks for
        // `happy context`.
        this.rpcHandlerManager.registerHandler('detect-providers', async () => {
            const { stdout } = await execAsync(PROVIDER_DETECTION_COMMAND, { cwd: homedir(), timeout: 15_000 });
            const providers = stdout.split('\n').filter((line) => line.endsWith(':true')).map((line) => line.slice(0, -':true'.length));
            return { providers, hostname: hostname() };
        });
    }

    private wakeHibernatedSessionHandler?: (sessionId: string) => Promise<{ ok: boolean; reason?: string; error?: string }>;
    private readonly inPlaceSessionLocks = new Map<string, { lock: AsyncLock; refs: number }>();

    private async withInPlaceSessionLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
        let entry = this.inPlaceSessionLocks.get(sessionId);
        if (!entry) {
            entry = { lock: new AsyncLock(), refs: 0 };
            this.inPlaceSessionLocks.set(sessionId, entry);
        }
        entry.refs += 1;
        try {
            return await entry.lock.inLock(fn);
        } finally {
            entry.refs -= 1;
            if (entry.refs === 0 && this.inPlaceSessionLocks.get(sessionId) === entry) {
                this.inPlaceSessionLocks.delete(sessionId);
            }
        }
    }

    setWakeHibernatedSessionHandler(
        handler: (sessionId: string) => Promise<{ ok: boolean; reason?: string; error?: string }>
    ) {
        this.wakeHibernatedSessionHandler = handler;
    }

    setRPCHandlers({
        spawnSession,
        stopSession,
        requestShutdown,
        orchestratorCancel,
        orchestratorShellDispatch,
        orchestratorTransfer,
        orchestratorReconcile,
        scheduledTaskDispatch,
        scheduledTaskCancel,
        updateCli,
        checkCliUpdate,
        cliUpdatePreflight,
        updateAgentCli,
        syncUsageNow,
        loadAccountKey,
        emulatorControl,
        emulatorStreamDemand,
        emulatorStreamInput,
        emulatorStreamDisconnect,
        emulatorRtcSignal,
        computerControl,
        computerStreamDemand,
        computerStreamInput,
        computerStreamDisconnect,
        computerRtcSignal,
        terminalRtcSignal,
    }: MachineRpcHandlers) {
        this.orchestratorReconcile = orchestratorReconcile;
        this.loadAccountKeyHandler = loadAccountKey ?? null;
        this.emulatorControlHandler = emulatorControl ?? null;
        this.emulatorStreamDemandHandler = emulatorStreamDemand ?? null;
        this.emulatorStreamInputHandler = emulatorStreamInput ?? null;
        this.emulatorStreamDisconnectHandler = emulatorStreamDisconnect ?? null;
        this.emulatorRtcSignalHandler = emulatorRtcSignal ?? null;
        this.computerControlHandler = computerControl ?? null;
        this.computerStreamDemandHandler = computerStreamDemand ?? null;
        this.computerStreamInputHandler = computerStreamInput ?? null;
        this.computerStreamDisconnectHandler = computerStreamDisconnect ?? null;
        this.computerRtcSignalHandler = computerRtcSignal ?? null;
        this.terminalRtcSignalHandler = terminalRtcSignal ?? null;

        // Register in-place session revival handler (for disconnected & archived sessions)
        this.rpcHandlerManager.registerHandler('resume-session-in-place', async (params: any) => {
            const sessionId = typeof params?.sessionId === 'string' ? params.sessionId.trim() : '';
            const sessionTag = typeof params?.sessionTag === 'string' ? params.sessionTag.trim() : '';
            const encryptionKeyBase64 = typeof params?.encryptionKeyBase64 === 'string' ? params.encryptionKeyBase64.trim() : undefined;
            const directory = typeof params?.directory === 'string' ? params.directory.trim() : '';
            const agent = typeof params?.agent === 'string' ? params.agent.trim() : '';
            const nativeSessionId = typeof params?.nativeSessionId === 'string' ? params.nativeSessionId.trim() : '';
            const qoderBuild = parseQoderBuild(params?.qoderBuild);
            const permissionMode = typeof params?.permissionMode === 'string' ? params.permissionMode.trim() : undefined;
            const appendSystemPrompt = typeof params?.appendSystemPrompt === 'string' ? params.appendSystemPrompt : undefined;
            const mcpServers = Array.isArray(params?.mcpServers) ? params.mcpServers : undefined;

            if (!sessionId || !sessionTag || !directory || !agent || !nativeSessionId) {
                return {
                    type: 'error',
                    reason: 'invalid_params',
                    errorMessage: 'Missing required parameters for in-place resume',
                };
            }

            if (!existsSync(directory)) {
                return {
                    type: 'error',
                    reason: 'directory_not_found',
                    errorMessage: `Directory not found: ${directory}`,
                };
            }

            const allowedAgents = new Set(['claude', 'codex', 'gemini', 'antigravity', 'deepseek', 'qoder']);
            if (!allowedAgents.has(agent)) {
                return {
                    type: 'error',
                    reason: 'unsupported_agent',
                    errorMessage: `Unsupported agent for in-place resume: ${agent}`,
                };
            }

            let resolvedResumeId = nativeSessionId;
            let resolvedCodexHome: string | undefined;

            if (agent === 'claude') {
                const projectId = await findClaudeProjectId(nativeSessionId);
                if (!projectId) {
                    return {
                        type: 'error',
                        reason: 'native_session_not_found',
                        errorMessage: 'Claude session history is no longer available on this machine.',
                    };
                }
            } else if (agent === 'codex') {
                let rolloutPath = findCodexSessionFile(nativeSessionId);
                if (!rolloutPath) {
                    try {
                        rolloutPath = await this.codexArchiveLock.inLock(async () => {
                            try {
                                resolvedCodexHome = await restoreCodexSession(nativeSessionId);
                                return findCodexSessionFile(nativeSessionId, resolvedCodexHome) ?? findCodexSessionFile(nativeSessionId);
                            } finally {
                                this.codexCache.invalidate();
                            }
                        });
                    } catch (error) {
                        logger.debug('[API MACHINE] restoreCodexSession failed during in-place resume:', error);
                    }
                }
                if (!rolloutPath) {
                    return {
                        type: 'error',
                        reason: 'native_session_not_found',
                        errorMessage: 'Codex session history is no longer available on this machine.',
                    };
                }
                resolvedResumeId = rolloutPath;
            }

            return this.withInPlaceSessionLock(sessionId, async () => {
                logger.debug(`[API MACHINE] Resuming session ${sessionId} in place (agent=${agent}, cwd=${directory})`);

                const result = await spawnSession({
                    directory,
                    agent: agent as 'claude' | 'codex' | 'gemini' | 'antigravity' | 'deepseek' | 'qoder',
                    qoderBuild,
                    machineId: this.machine.id,
                    approvedNewDirectoryCreation: false,
                    resumeSessionId: resolvedResumeId,
                    skipForkSession: true,
                    appendSystemPrompt,
                    ...(mcpServers?.length ? { mcpServers } : {}),
                    environmentVariables: {
                        [WAKE_SESSION_TAG_ENV]: sessionTag,
                        [WAKE_IN_PLACE_ENV]: '1',
                        ...(encryptionKeyBase64 ? { [WAKE_ENCRYPTION_KEY_ENV]: encryptionKeyBase64 } : {}),
                        ...(permissionMode ? { [INITIAL_PERMISSION_MODE_ENV]: permissionMode } : {}),
                        ...(resolvedCodexHome ? { CODEX_HOME: resolvedCodexHome } : {}),
                    },
                });

                if (result.type === 'success') {
                    deleteHibernatedSessionSnapshot(sessionId);
                    return { type: 'success', sessionId: result.sessionId };
                }

                return {
                    type: 'error',
                    reason: result.type === 'requestToApproveDirectoryCreation' ? 'directory_not_found' : 'spawn_failed',
                    errorMessage: result.type === 'error' ? result.errorMessage : `Directory not found: ${directory}`,
                };
            });
        });

        // Register spawn session handler
        this.rpcHandlerManager.registerHandler('spawn-happy-session', async (params: any) => {
            const { directory, sessionId, resumeSessionId, sessionTitle, appendSystemPrompt, forkedFrom, skipForkSession, machineId, approvedNewDirectoryCreation, agent, qoderBuild, token, environmentVariables, worktreeBasePath, worktreeBranchName, workspaceRepos, workspacePath, repoScripts, mcpServers } = params || {};
            const logSafeParams = params && typeof params === 'object' && !Array.isArray(params)
                ? {
                    ...params,
                    ...(params.token ? { token: '[REDACTED]' } : {}),
                    ...(params.environmentVariables && typeof params.environmentVariables === 'object' && !Array.isArray(params.environmentVariables)
                        ? { environmentVariables: Object.keys(params.environmentVariables) }
                        : {}),
                }
                : params;
            logger.debug(`[API MACHINE] Spawning session with params: ${JSON.stringify(logSafeParams)}`);

            if (!directory) {
                throw new Error('Directory is required');
            }

            // Ordinary app-initiated spawns must never carry subsession ownership; only
            // SESSION_PEER_SPAWN_RPC may assign HAPPY_SUBSESSION_* variables.
            // Also guard against non-plain objects, non-string values, or malformed env keys.
            const sanitizedEnvironmentVariables: Record<string, string> | undefined = environmentVariables && typeof environmentVariables === 'object' && !Array.isArray(environmentVariables)
                ? Object.fromEntries(
                    Object.entries(environmentVariables).filter(
                        (entry): entry is [string, string] => {
                            const [key, value] = entry;
                            return (
                                typeof key === 'string' &&
                                key.length > 0 &&
                                !key.includes('=') &&
                                !key.includes('\0') &&
                                !key.startsWith('HAPPY_SUBSESSION_') &&
                                typeof value === 'string'
                            );
                        },
                    ),
                )
                : undefined;

            const result = await spawnSession({ directory, sessionId, resumeSessionId, sessionTitle, appendSystemPrompt, forkedFrom, skipForkSession, machineId, approvedNewDirectoryCreation, agent, qoderBuild: parseQoderBuild(qoderBuild), token, environmentVariables: sanitizedEnvironmentVariables, worktreeBasePath, worktreeBranchName, workspaceRepos, workspacePath, repoScripts, mcpServers });

            switch (result.type) {
                case 'success':
                    this.claudeCache.invalidate();
                    this.codexCache.invalidate();
                    this.geminiCache.invalidate();
                    this.antigravityCache.invalidate();
                    this.deepseekCache.invalidate();
                    Object.values(this.qoderCaches).forEach((cache) => cache.invalidate());
                    logger.debug(`[API MACHINE] Spawned session ${result.sessionId}`);
                    return { type: 'success', sessionId: result.sessionId };

                case 'requestToApproveDirectoryCreation':
                    logger.debug(`[API MACHINE] Requesting directory creation approval for: ${result.directory}`);
                    return { type: 'requestToApproveDirectoryCreation', directory: result.directory };

                case 'error':
                    throw new Error(result.errorMessage);
            }
        });

        // Sealed cross-session spawn & offline-subsession wake/resume handler
        if (loadAccountKey) {
            this.rpcHandlerManager.registerHandler(SESSION_PEER_SPAWN_RPC, async (rawParams: unknown) => {
                const accountKey = await loadAccountKey();
                const req = openPeerPayload<PeerSpawnRequestPayload>(rawParams, accountKey, {
                    purpose: 'session-peer-spawn',
                    targetMachineId: this.machine.id,
                });

                const allowedAgents = new Set(['claude', 'codex', 'gemini', 'antigravity', 'deepseek', 'qoder']);
                let agent: SpawnSessionOptions['agent'] | undefined;
                let qoderBuild: QoderBuild | undefined = parseQoderBuild(req.qoderBuild);
                if (req.agent === 'qodercn') {
                    agent = 'qoder';
                    qoderBuild = 'cn';
                } else if (req.agent && allowedAgents.has(req.agent)) {
                    agent = req.agent as SpawnSessionOptions['agent'];
                }

                let resumeSessionId = typeof req.resumeSessionId === 'string' && req.resumeSessionId.trim()
                    ? req.resumeSessionId.trim()
                    : undefined;
                let targetDirectory = typeof req.directory === 'string' && req.directory.trim()
                    ? req.directory.trim()
                    : '';
                let bindingCodexHome: string | undefined;

                if (req.resumeSubsessionId) {
                    try {
                        const binding = readSessionBinding(req.resumeSubsessionId);
                        if (binding) {
                            bindingCodexHome = binding.codexHome;
                            if (!resumeSessionId) {
                                resumeSessionId = pickLatestNativeSessionId(binding);
                            }
                            if (!targetDirectory && binding.cwd && existsSync(binding.cwd)) {
                                targetDirectory = binding.cwd;
                            }
                            if (!agent) {
                                const bindingProvider: string = binding.provider;
                                if (bindingProvider === 'qodercn') {
                                    agent = 'qoder';
                                    qoderBuild = qoderBuild ?? 'cn';
                                } else if (allowedAgents.has(bindingProvider)) {
                                    agent = bindingProvider as SpawnSessionOptions['agent'];
                                }
                            }
                        }
                    } catch {
                        // Best-effort binding lookup
                    }
                }

                // Codex's HAPPY_CODEX_RESUME_FILE expects a rollout .jsonl file path, not a bare thread UUID.
                if (agent === 'codex' && resumeSessionId && !existsSync(resumeSessionId)) {
                    const resolvedRollout = findCodexSessionFile(resumeSessionId, bindingCodexHome)
                        ?? (bindingCodexHome ? findCodexSessionFile(resumeSessionId) : null);
                    if (resolvedRollout) {
                        resumeSessionId = resolvedRollout;
                    } else {
                        logger.debug(`[API MACHINE] Codex rollout file not found for resumeSessionId=${resumeSessionId}; starting fresh thread`);
                        resumeSessionId = undefined;
                    }
                }

                if (!targetDirectory) {
                    targetDirectory = homedir();
                }

                let worktreeBasePath: string | undefined = req.worktreeBasePath;
                let worktreeBranchName: string | undefined = req.worktreeBranchName;
                if (req.useWorktree && !req.resumeSubsessionId) {
                    try {
                        const worktreePrefix = req.subsession ? 'subsession' : 'session';
                        const wt = createScheduledWorktree(targetDirectory, req.sessionTitle, new Date(), worktreePrefix);
                        targetDirectory = wt.worktreePath;
                        worktreeBasePath = wt.basePath;
                        worktreeBranchName = wt.branchName;
                    } catch (error) {
                        return sealPeerPayload({
                            v: 1,
                            purpose: 'session-peer-response',
                            ok: false,
                            code: 'worktree_failed',
                            error: error instanceof Error ? error.message : String(error),
                        }, accountKey);
                    }
                }

                const envVars: Record<string, string> = {
                    ...(req.subsession ? buildSubsessionEnvVars(req.subsession) : {}),
                    ...(typeof req.modelMode === 'string' && req.modelMode.trim()
                        ? { [INITIAL_MODEL_MODE_ENV]: req.modelMode.trim() }
                        : {}),
                    ...(typeof req.permissionMode === 'string' && req.permissionMode.trim()
                        ? { [INITIAL_PERMISSION_MODE_ENV]: req.permissionMode.trim() }
                        : {}),
                    ...(typeof req.notificationsMuted === 'boolean'
                        ? { [INITIAL_NOTIFICATIONS_MUTED_ENV]: req.notificationsMuted ? '1' : '0' }
                        : {}),
                };
                const environmentVariables = Object.keys(envVars).length > 0 ? envVars : undefined;

                const result = await spawnSession({
                    directory: targetDirectory,
                    agent,
                    qoderBuild,
                    sessionTitle: req.sessionTitle,
                    machineId: this.machine.id,
                    approvedNewDirectoryCreation: Boolean(req.createDirectory),
                    ...(resumeSessionId ? { resumeSessionId, skipForkSession: true } : {}),
                    ...(req.resumeSubsessionId ? { forkedFrom: { sessionId: req.resumeSubsessionId } } : {}),
                    ...(environmentVariables ? { environmentVariables } : {}),
                    ...(worktreeBasePath ? { worktreeBasePath, worktreeBranchName } : {}),
                });
                if (result.type === 'success') {
                    return sealPeerPayload({
                        v: 1,
                        purpose: 'session-peer-response',
                        ok: true,
                        sessionId: result.sessionId,
                        machineId: this.machine.id,
                        directory: targetDirectory,
                        ...(worktreeBasePath ? { worktreeBasePath, worktreeBranchName } : {}),
                    }, accountKey);
                }
                if (result.type === 'requestToApproveDirectoryCreation') {
                    return sealPeerPayload({
                        v: 1,
                        purpose: 'session-peer-response',
                        ok: false,
                        code: 'directory_not_found',
                        error: `Directory does not exist on target machine: ${result.directory} (pass --create-dir to create it automatically)`,
                    }, accountKey);
                }
                return sealPeerPayload({
                    v: 1,
                    purpose: 'session-peer-response',
                    ok: false,
                    code: 'spawn_failed',
                    error: result.errorMessage,
                }, accountKey);
            });
        }

        // Register archive-workspace handler
        this.rpcHandlerManager.registerHandler('archive-workspace', async (params: any) => {
            const { workspacePath, repos } = params || {};
            if (!workspacePath || !repos || !Array.isArray(repos)) {
                return { success: false, error: 'Missing workspacePath or repos' };
            }

            const results: Array<{ repo: string; success: boolean; error?: string }> = [];

            for (const repo of repos) {
                const { worktreePath, basePath, branchName, archiveScript, deleteBranch } = repo;
                try {
                    // Run archive script if configured
                    if (archiveScript) {
                        logger.info(`[DAEMON] Running archive script in ${worktreePath}...`);
                        execSync(archiveScript, { cwd: worktreePath, stdio: 'pipe', timeout: 300000 });
                        logger.info(`[DAEMON] Archive script completed for ${worktreePath}`);
                    }

                    // Remove worktree (use execFileSync to avoid shell injection)
                    try {
                        execFileSync('git', ['worktree', 'remove', '--force', worktreePath], {
                            cwd: basePath, stdio: 'pipe', timeout: 30000
                        });
                    } catch (err: any) {
                        logger.warn(`[DAEMON] git worktree remove failed: ${err.message}`);
                    }

                    // Delete branch if requested (use execFileSync to avoid shell injection)
                    if (deleteBranch && branchName) {
                        try {
                            execFileSync('git', ['branch', '-D', branchName], {
                                cwd: basePath, stdio: 'pipe', timeout: 10000
                            });
                        } catch (err: any) {
                            logger.warn(`[DAEMON] git branch -D failed: ${err.message}`);
                        }
                    }

                    results.push({ repo: worktreePath, success: true });
                } catch (err: any) {
                    logger.warn(`[DAEMON] Archive failed for ${worktreePath}: ${err.message}`);
                    results.push({ repo: worktreePath, success: false, error: err.message });
                }
            }

            // Clean up workspace directory if empty
            try {
                const entries = readdirSync(workspacePath);
                if (entries.length === 0) {
                    rmdirSync(workspacePath);
                    logger.info(`[DAEMON] Removed empty workspace directory: ${workspacePath}`);
                }
            } catch {
                // Ignore — workspace dir might not exist or not be empty
            }

            return { success: results.every(r => r.success), results };
        });

        // Register stop session handler
        this.rpcHandlerManager.registerHandler('stop-session', (params: any) => {
            const { sessionId } = params || {};

            if (!sessionId) {
                throw new Error('Session ID is required');
            }

            const success = stopSession(sessionId);
            if (!success) {
                throw new Error('Session not found or failed to stop');
            }

            this.claudeCache.invalidate();
            this.codexCache.invalidate();
            this.geminiCache.invalidate();
            this.antigravityCache.invalidate();
            this.deepseekCache.invalidate();
            Object.values(this.qoderCaches).forEach((cache) => cache.invalidate());

            logger.debug(`[API MACHINE] Stopped session ${sessionId}`);
            return { message: 'Session stopped' };
        });

        // Register stop daemon handler
        this.rpcHandlerManager.registerHandler('stop-daemon', () => {
            logger.debug('[API MACHINE] Received stop-daemon RPC request');

            // Trigger shutdown callback after a delay
            setTimeout(() => {
                logger.debug('[API MACHINE] Initiating daemon shutdown from RPC');
                requestShutdown();
            }, 100);

            return { message: 'Daemon stop request acknowledged, starting shutdown sequence...' };
        });

        // Register orchestrator cancel handler
        this.rpcHandlerManager.registerHandler('orchestrator-cancel', async (params: any) => {
            const { executionId, runId, taskId, dispatchToken } = params || {};

            if (!executionId || typeof executionId !== 'string') {
                throw new Error('executionId is required');
            }
            if (!runId || typeof runId !== 'string') {
                throw new Error('runId is required');
            }
            if (!taskId || typeof taskId !== 'string') {
                throw new Error('taskId is required');
            }
            if (!dispatchToken || typeof dispatchToken !== 'string') {
                throw new Error('dispatchToken is required');
            }

            return orchestratorCancel({
                executionId,
                runId,
                taskId,
                dispatchToken,
            });
        });

        if (scheduledTaskDispatch) {
            this.rpcHandlerManager.registerHandler('scheduled-task-dispatch', async (params: any) => {
                const parsed = ScheduledTaskDispatchPayloadSchema.safeParse(params);
                if (!parsed.success) {
                    throw new Error(`Invalid scheduled-task-dispatch payload: ${parsed.error.message}`);
                }
                return scheduledTaskDispatch(parsed.data);
            });
        }

        if (scheduledTaskCancel) {
            this.rpcHandlerManager.registerHandler('scheduled-task-cancel', async (params: any) => {
                const parsed = ScheduledTaskCancelPayloadSchema.safeParse(params);
                if (!parsed.success) {
                    throw new Error(`Invalid scheduled-task-cancel payload: ${parsed.error.message}`);
                }
                return scheduledTaskCancel(parsed.data);
            });
        }

        // Register orchestrator shell dispatch handler: runs a command on this machine for another one.
        // Left unregistered when turned off, so the server can tell (and say so) before dispatching.
        if (orchestratorShellDispatch) {
            this.rpcHandlerManager.registerHandler('orchestrator-sealed-shell-dispatch', async (params: any) => {
                const { executionId, runId, taskId, dispatchToken, provider, prompt, timeoutMs } = params || {};

                for (const [name, value] of Object.entries({ executionId, runId, taskId, dispatchToken })) {
                    if (!value || typeof value !== 'string') {
                        throw new Error(`${name} is required`);
                    }
                }
                if (provider !== 'shell') {
                    throw new Error(`Unsupported provider: ${provider}`);
                }
                if (typeof prompt !== 'string' || prompt.trim().length === 0) {
                    throw new Error('prompt is required');
                }
                if (timeoutMs !== null && (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
                    throw new Error('timeoutMs must be null or a positive number');
                }

                return orchestratorShellDispatch({
                    executionId,
                    runId,
                    taskId,
                    dispatchToken,
                    provider,
                    prompt,
                    timeoutMs: timeoutMs === null ? null : Math.floor(timeoutMs),
                });
            });
        }

        // Register orchestrator transfer handlers: this machine receives a file or directory from
        // another one, or sends one to another. Left unregistered with remote shell turned off.
        if (orchestratorTransfer) {
            this.rpcHandlerManager.registerHandler('orchestrator-sealed-transfer-dispatch', async (params: any) => {
                const { executionId, runId, taskId, dispatchToken, provider, prompt, timeoutMs } = params || {};

                for (const [name, value] of Object.entries({ executionId, runId, taskId, dispatchToken, prompt })) {
                    if (!value || typeof value !== 'string') {
                        throw new Error(`${name} is required`);
                    }
                }
                if (provider !== 'transfer') {
                    throw new Error(`Unsupported provider: ${provider}`);
                }
                if (timeoutMs !== null && (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
                    throw new Error('timeoutMs must be null or a positive number');
                }

                return orchestratorTransfer.dispatch({
                    executionId,
                    runId,
                    taskId,
                    dispatchToken,
                    provider,
                    prompt,
                    timeoutMs: timeoutMs === null ? null : Math.floor(timeoutMs),
                });
            });
            this.rpcHandlerManager.registerHandler('orchestrator-sealed-transfer-source', async (params: any) => {
                const { transferId, spec, op, publicKey, index } = params || {};
                if (!transferId || typeof transferId !== 'string' || !spec || typeof spec !== 'string') {
                    throw new Error('transferId and spec are required');
                }
                if (op === 'open' && typeof publicKey === 'string') {
                    return orchestratorTransfer.serveSource({ transferId, spec, op, publicKey });
                }
                if (op === 'read' && Number.isSafeInteger(index) && index >= 0) {
                    return orchestratorTransfer.serveSource({ transferId, spec, op, index });
                }
                if (op === 'close') {
                    return orchestratorTransfer.serveSource({ transferId, spec, op });
                }
                throw new Error(`Invalid transfer step: ${op}`);
            });
        }

        // Upgrade the CLI on this machine from the app
        this.rpcHandlerManager.registerHandler('update-cli', () => updateCli());
        this.rpcHandlerManager.registerHandler('check-cli-update', (params: { maxAgeMs?: unknown } | undefined) => {
            const maxAgeMs = Number(params?.maxAgeMs);
            return checkCliUpdate(Number.isFinite(maxAgeMs) && maxAgeMs >= 0 ? maxAgeMs : 0);
        });
        this.rpcHandlerManager.registerHandler('cli-update-preflight', () => cliUpdatePreflight());
        this.rpcHandlerManager.registerHandler('agent-cli-update', (params: { agent?: unknown } | undefined) => {
            return updateAgentCli(typeof params?.agent === 'string' ? params.agent : undefined);
        });
        if (syncUsageNow) {
            this.rpcHandlerManager.registerHandler('usage-sync-now', () => syncUsageNow());
        }

        // Search the messages every session on this machine has archived, across agents
        this.rpcHandlerManager.registerHandler('search-messages', async (params: unknown) => {
            return searchMessageArchive(searchMessagesRequestSchema.parse(params));
        });

        // Discover slash commands and skills for a directory before any session runs there
        this.rpcHandlerManager.registerHandler('discover-capabilities', async (params: any) => {
            const { agent, directory } = params || {};
            if (!directory || typeof directory !== 'string') {
                throw new Error('directory is required');
            }
            if (agent !== 'claude' && agent !== 'codex' && agent !== 'gemini' && agent !== 'qoder' && agent !== 'antigravity' && agent !== 'deepseek') {
                throw new Error(`Unsupported agent: ${agent}`);
            }
            return discoverCapabilities(agent as DiscoverCapabilitiesAgent, directory, undefined, parseQoderBuild(params?.qoderBuild));
        });

        // Inspect native project configuration (Claude memories, instruction files, trust states,
        // permission rules, repo MCP configs, and repo skills)
        this.rpcHandlerManager.registerHandler(PROJECT_CONFIG_INSPECT_RPC, async (params: unknown) => {
            const { directory } = ProjectConfigInspectRequestSchema.parse(params);
            return inspectProjectConfig(directory);
        });

        // Mutate native project configuration with strict path containment and symlink validation
        this.rpcHandlerManager.registerHandler(PROJECT_CONFIG_MUTATE_RPC, async (params: unknown) => {
            const parsed = ProjectConfigMutateRequestSchema.safeParse(params);
            if (!parsed.success) {
                return {
                    ok: false,
                    code: 'invalid_request',
                    error: parsed.error.message,
                };
            }
            return mutateProjectConfig(parsed.data.directory, parsed.data.action);
        });

        // Mobile emulator control (Android + iOS), validated and dispatched via EmulatorManager
        if (emulatorControl) {
            this.rpcHandlerManager.registerHandler(EMULATOR_CONTROL_RPC, async (params: unknown) => {
                return emulatorControl(params);
            });
        }

        // Cross-machine E2EE peer emulator control sealed with the shared account key
        if (loadAccountKey && emulatorControl) {
            this.rpcHandlerManager.registerHandler(EMULATOR_PEER_CONTROL_RPC, async (rawParams: unknown) => {
                const accountKey = await loadAccountKey();
                const req = openPeerPayload<{ request: EmulatorControlRequest }>(rawParams, accountKey, {
                    purpose: 'emulator-peer-control',
                    targetMachineId: this.machine.id,
                });
                const response = await emulatorControl(req.request);
                return sealPeerPayload({ response }, accountKey, {
                    purpose: 'session-peer-response',
                });
            });
        }

        // Desktop computer control (accessibility snapshots + input actions)
        if (computerControl) {
            this.rpcHandlerManager.registerHandler(COMPUTER_RPC_METHOD, async (params: unknown) => {
                return computerControl(params);
            });
        }

        // Cross-machine E2EE peer computer control sealed with the shared account key
        if (loadAccountKey && computerControl) {
            this.rpcHandlerManager.registerHandler(COMPUTER_PEER_RPC_METHOD, async (rawParams: unknown) => {
                const accountKey = await loadAccountKey();
                const req = openPeerPayload<{ targetMachineId?: string; request: ComputerControlRequest }>(
                    rawParams,
                    accountKey,
                    {
                        purpose: COMPUTER_PEER_PURPOSE,
                        targetMachineId: this.machine.id,
                    },
                );
                if (req.targetMachineId && req.targetMachineId !== this.machine.id) {
                    throw new Error('Computer peer control targetMachineId mismatch');
                }
                const response = await computerControl(req.request, { source: 'peer' });
                return sealPeerPayload({ response }, accountKey, {
                    purpose: 'session-peer-response',
                });
            });
        }

        // List Claude sessions from local index
        this.rpcHandlerManager.registerHandler('claude-list-sessions', async (params: any) => {
            const offset = typeof params?.offset === 'number' && params.offset >= 0 ? Math.floor(params.offset) : 0;
            const limit = typeof params?.limit === 'number' && params.limit > 0 ? Math.floor(params.limit) : 50;
            const query = typeof params?.query === 'string' ? params.query : undefined;
            const waitForRefresh = params?.waitForRefresh === true;
            return this.claudeCache.list({ offset, limit, query, waitForRefresh });
        });

        // Get preview messages from a Claude session
        this.rpcHandlerManager.registerHandler('claude-session-preview', async (params: any) => {
            const { projectId: requestedProjectId, sessionId, limit = 10 } = params || {};

            if (!sessionId || typeof sessionId !== 'string') {
                throw new Error('sessionId is required');
            }

            // Callers that only know the session id (e.g. an orchestrator task) omit the project id
            const projectId = typeof requestedProjectId === 'string' && requestedProjectId
                ? requestedProjectId
                : await findClaudeProjectId(sessionId);
            if (!projectId) {
                return { messages: [] };
            }

            const messageLimit = typeof limit === 'number' && limit > 0 ? Math.min(Math.floor(limit), 50) : 10;
            const messages = await getClaudeSessionPreview(projectId, sessionId, messageLimit);
            return { messages };
        });

        // Get user messages with UUIDs for the duplicate/fork feature
        this.rpcHandlerManager.registerHandler('claude-session-user-messages', async (params: any) => {
            const { sessionId, limit = 100, beforeIndex, preview } = params || {};

            if (!sessionId || typeof sessionId !== 'string') {
                throw new Error('sessionId is required');
            }

            // Find the project ID for this session
            const projectId = await findClaudeProjectId(sessionId);
            if (!projectId) {
                throw new Error('Session not found');
            }

            const messageLimit = typeof limit === 'number' && limit > 0 ? Math.min(Math.floor(limit), 100) : 100;
            const allMessages = await readAllClaudeSessionUserMessages(projectId, sessionId);
            return { ...paginateSessionUserMessages(allMessages, messageLimit, beforeIndex, preview === true), projectId };
        });

        this.rpcHandlerManager.registerHandler('claude-resolve-fork-target', async (params: any) => {
            const { sessionId, text, createdAt } = params || {};
            if (!sessionId || typeof sessionId !== 'string') throw new Error('sessionId is required');
            if (typeof text !== 'string') throw new Error('text is required');
            const projectId = await findClaudeProjectId(sessionId);
            if (!projectId) throw new Error('Session not found');
            const messages = await readAllClaudeSessionUserMessages(projectId, sessionId);
            const message = resolveSessionUserMessage(messages, { text, createdAt });
            return { message: message ? { uuid: message.uuid, timestamp: message.timestamp, index: message.index } : null, projectId };
        });

        this.rpcHandlerManager.registerHandler('claude-session-user-message', async (params: any) => {
            const { sessionId, uuid } = params || {};
            if (!sessionId || typeof sessionId !== 'string') throw new Error('sessionId is required');
            if (!uuid || typeof uuid !== 'string') throw new Error('uuid is required');
            const projectId = await findClaudeProjectId(sessionId);
            if (!projectId) throw new Error('Session not found');
            const messages = await readAllClaudeSessionUserMessages(projectId, sessionId);
            return { message: messages.find((message) => message.uuid === uuid) ?? null, projectId };
        });

        // Fork and truncate a Claude session for the duplicate feature
        this.rpcHandlerManager.registerHandler('claude-duplicate-session', async (params: any) => {
            const { sessionId, truncateBeforeUuid } = params || {};

            if (!sessionId || typeof sessionId !== 'string') {
                throw new Error('sessionId is required');
            }
            if (!truncateBeforeUuid || typeof truncateBeforeUuid !== 'string') {
                throw new Error('truncateBeforeUuid is required');
            }

            // Find the project ID for this session
            const projectId = await findClaudeProjectId(sessionId);
            if (!projectId) {
                throw new Error('Session not found');
            }

            const result = await forkAndTruncateSession(projectId, sessionId, truncateBeforeUuid);
            return result;
        });

        // Fork a Claude session without truncation (used by resume flows)
        this.rpcHandlerManager.registerHandler('claude-fork-session', async (params: any) => {
            const { sessionId } = params || {};

            if (!sessionId || typeof sessionId !== 'string') {
                throw new Error('sessionId is required');
            }

            // Find the project ID for this session
            const projectId = await findClaudeProjectId(sessionId);
            if (!projectId) {
                throw new Error('Session not found');
            }

            const result = await forkSession(projectId, sessionId);
            return result;
        });

        // --- Gemini session handlers ---

        // Get user messages from a Gemini session JSONL
        this.rpcHandlerManager.registerHandler('gemini-session-user-messages', async (params: any) => {
            const { sessionId, limit = 100, beforeIndex } = params || {};
            if (!sessionId || typeof sessionId !== 'string') {
                throw new Error('sessionId is required');
            }
            const messageLimit = typeof limit === 'number' && limit > 0 ? Math.min(Math.floor(limit), 100) : 100;
            const lines = await readGeminiSessionLog(sessionId);
            let userIndex = 0;
            const allMessages: SessionUserMessage[] = lines.flatMap((l) => {
                if (l.type !== 'user') return [];
                const content = userPromptText(l.message);
                return content ? [{ uuid: l.uuid, content, timestamp: new Date(l.timestamp).toISOString(), index: userIndex++ }] : [];
            });
            return paginateSessionUserMessages(allMessages, messageLimit, beforeIndex);
        });

        this.rpcHandlerManager.registerHandler('gemini-resolve-fork-target', async (params: any) => {
            const { sessionId, text, createdAt } = params || {};
            if (!sessionId || typeof sessionId !== 'string') throw new Error('sessionId is required');
            if (typeof text !== 'string') throw new Error('text is required');
            const lines = await readGeminiSessionLog(sessionId);
            let userIndex = 0;
            const messages: SessionUserMessage[] = lines.filter(l => l.type === 'user').map(l => ({
                uuid: l.uuid,
                content: l.message,
                timestamp: new Date(l.timestamp).toISOString(),
                index: userIndex++,
            }));
            const message = resolveSessionUserMessage(messages, { text, createdAt });
            return { message: message ? { uuid: message.uuid, timestamp: message.timestamp, index: message.index } : null };
        });

        this.rpcHandlerManager.registerHandler('gemini-session-user-message', async (params: any) => {
            const { sessionId, uuid } = params || {};
            if (!sessionId || typeof sessionId !== 'string') throw new Error('sessionId is required');
            if (!uuid || typeof uuid !== 'string') throw new Error('uuid is required');
            const lines = await readGeminiSessionLog(sessionId);
            let userIndex = 0;
            const messages: SessionUserMessage[] = lines.filter(l => l.type === 'user').map(l => ({
                uuid: l.uuid,
                content: l.message,
                timestamp: new Date(l.timestamp).toISOString(),
                index: userIndex++,
            }));
            return { message: messages.find((message) => message.uuid === uuid) ?? null };
        });

        // Fork and truncate a Gemini session for duplicate
        this.rpcHandlerManager.registerHandler('gemini-duplicate-session', async (params: any) => {
            const { sessionId, truncateBeforeUuid } = params || {};
            if (!sessionId || typeof sessionId !== 'string') {
                throw new Error('sessionId is required');
            }
            if (!truncateBeforeUuid || typeof truncateBeforeUuid !== 'string') {
                throw new Error('truncateBeforeUuid is required');
            }
            return await forkAndTruncateGeminiSession(sessionId, truncateBeforeUuid);
        });

        // Fork a Gemini session without truncation (resume)
        this.rpcHandlerManager.registerHandler('gemini-fork-session', async (params: any) => {
            const { sessionId } = params || {};
            if (!sessionId || typeof sessionId !== 'string') {
                throw new Error('sessionId is required');
            }
            return await forkGeminiSession(sessionId);
        });

        // Copy a Qoder conversation into a new Qoder session
        this.rpcHandlerManager.registerHandler('qoder-fork-session', async (params: any) => {
            const { sessionId, directory } = params || {};
            if (!sessionId || typeof sessionId !== 'string' || !directory || typeof directory !== 'string') {
                throw new Error('sessionId and directory are required');
            }
            try {
                return { success: true, newSessionId: await forkQoderSession(sessionId, directory, requestedQoderBuild(params)) };
            } catch (error) {
                return { success: false, errorMessage: error instanceof Error ? error.message : String(error) };
            }
        });

        // Copy an Antigravity conversation into a new agy session (agy has no ACP fork, so it is copied on disk)
        this.rpcHandlerManager.registerHandler('antigravity-fork-session', async (params: any) => {
            const { sessionId } = params || {};
            if (!sessionId || typeof sessionId !== 'string') {
                throw new Error('sessionId is required');
            }
            try {
                return { success: true, newSessionId: await forkAntigravitySession(sessionId) };
            } catch (error) {
                return { success: false, errorMessage: error instanceof Error ? error.message : String(error) };
            } finally {
                this.antigravityCache.invalidate();
            }
        });

        // Copy an Antigravity conversation up to a user message, for the duplicate and fork-from-message features.
        // A name of its own, so an older CLI fails the call instead of copying the whole conversation.
        this.rpcHandlerManager.registerHandler('antigravity-duplicate-session', async (params: any) => {
            const { sessionId, truncateBeforeUuid } = params || {};
            if (!sessionId || typeof sessionId !== 'string') throw new Error('sessionId is required');
            if (!truncateBeforeUuid || typeof truncateBeforeUuid !== 'string') throw new Error('truncateBeforeUuid is required');
            try {
                return { success: true, newSessionId: await forkAntigravitySession(sessionId, { truncateBeforeUuid }) };
            } catch (error) {
                return { success: false, errorMessage: error instanceof Error ? error.message : String(error) };
            } finally {
                this.antigravityCache.invalidate();
            }
        });

        this.rpcHandlerManager.registerHandler('antigravity-list-sessions', async (params: any) => {
            const offset = typeof params?.offset === 'number' && params.offset >= 0 ? Math.floor(params.offset) : 0;
            const limit = typeof params?.limit === 'number' && params.limit > 0 ? Math.floor(params.limit) : 50;
            const query = typeof params?.query === 'string' ? params.query : undefined;
            const waitForRefresh = params?.waitForRefresh === true;
            return this.antigravityCache.list({ offset, limit, query, waitForRefresh });
        });

        // The tail of an Antigravity conversation from agy's transcript (or SQLite fallback), for preview
        this.rpcHandlerManager.registerHandler('antigravity-session-preview', async (params: any) => {
            const { sessionId, limit = 10 } = params || {};
            if (!sessionId || typeof sessionId !== 'string') throw new Error('sessionId is required');
            const messageLimit = typeof limit === 'number' && limit > 0 ? Math.min(Math.floor(limit), 50) : 10;
            return { messages: await getAntigravitySessionPreview(sessionId, messageLimit) };
        });

        this.rpcHandlerManager.registerHandler('deepseek-list-sessions', async (params: any) => {
            const offset = typeof params?.offset === 'number' && params.offset >= 0 ? Math.floor(params.offset) : 0;
            const limit = typeof params?.limit === 'number' && params.limit > 0 ? Math.floor(params.limit) : 50;
            const query = typeof params?.query === 'string' ? params.query : undefined;
            const waitForRefresh = params?.waitForRefresh === true;
            return this.deepseekCache.list({ offset, limit, query, waitForRefresh });
        });

        // The tail of a DeepSeek Harness conversation from dsh's JSONL log, for the orchestrator's live preview
        this.rpcHandlerManager.registerHandler('deepseek-session-preview', async (params: any) => {
            const { sessionId, limit = 10 } = params || {};
            if (!sessionId || typeof sessionId !== 'string') throw new Error('sessionId is required');
            const messageLimit = typeof limit === 'number' && limit > 0 ? Math.min(Math.floor(limit), 50) : 10;
            return { messages: deepSeekPreviewMessages(await readDeepSeekTranscript(sessionId), messageLimit) };
        });

        // Copy a DeepSeek session into a new dsh session (dsh's fork is not on ACP, so it is copied on disk)
        this.rpcHandlerManager.registerHandler('deepseek-fork-session', async (params: any) => {
            const { sessionId } = params || {};
            if (!sessionId || typeof sessionId !== 'string') throw new Error('sessionId is required');
            try {
                return { success: true, newSessionId: await forkDeepSeekSession(sessionId) };
            } catch (error) {
                return { success: false, errorMessage: error instanceof Error ? error.message : String(error) };
            } finally {
                this.deepseekCache.invalidate();
            }
        });

        // Copy a DeepSeek session up to a user message, for the duplicate and fork-from-message features
        this.rpcHandlerManager.registerHandler('deepseek-duplicate-session', async (params: any) => {
            const { sessionId, truncateBeforeUuid } = params || {};
            if (!sessionId || typeof sessionId !== 'string') throw new Error('sessionId is required');
            if (!truncateBeforeUuid || typeof truncateBeforeUuid !== 'string') throw new Error('truncateBeforeUuid is required');
            try {
                return { success: true, newSessionId: await forkDeepSeekSession(sessionId, { truncateBeforeUuid }) };
            } catch (error) {
                return { success: false, errorMessage: error instanceof Error ? error.message : String(error) };
            } finally {
                this.deepseekCache.invalidate();
            }
        });

        this.rpcHandlerManager.registerHandler('deepseek-session-user-messages', async (params: any) => {
            const { sessionId, limit = 100, beforeIndex, preview } = params || {};
            if (!sessionId || typeof sessionId !== 'string') throw new Error('sessionId is required');
            const messageLimit = typeof limit === 'number' && limit > 0 ? Math.min(Math.floor(limit), 100) : 100;
            return paginateSessionUserMessages(await readDeepSeekSessionUserMessages(sessionId), messageLimit, beforeIndex, preview === true);
        });

        this.rpcHandlerManager.registerHandler('deepseek-resolve-fork-target', async (params: any) => {
            const { sessionId, text, createdAt } = params || {};
            if (!sessionId || typeof sessionId !== 'string') throw new Error('sessionId is required');
            if (typeof text !== 'string') throw new Error('text is required');
            const message = resolveSessionUserMessage(await readDeepSeekSessionUserMessages(sessionId), { text, createdAt });
            return { message: message ? { uuid: message.uuid, timestamp: message.timestamp, index: message.index } : null };
        });

        this.rpcHandlerManager.registerHandler('deepseek-session-user-message', async (params: any) => {
            const { sessionId, uuid } = params || {};
            if (!sessionId || typeof sessionId !== 'string') throw new Error('sessionId is required');
            if (!uuid || typeof uuid !== 'string') throw new Error('uuid is required');
            return { message: (await readDeepSeekSessionUserMessages(sessionId)).find((message) => message.uuid === uuid) ?? null };
        });

        this.rpcHandlerManager.registerHandler('antigravity-session-user-messages', async (params: any) => {
            const { sessionId, limit = 100, beforeIndex, preview } = params || {};
            if (!sessionId || typeof sessionId !== 'string') throw new Error('sessionId is required');
            const messageLimit = typeof limit === 'number' && limit > 0 ? Math.min(Math.floor(limit), 100) : 100;
            return paginateSessionUserMessages(readAntigravitySessionUserMessages(sessionId), messageLimit, beforeIndex, preview === true);
        });

        this.rpcHandlerManager.registerHandler('antigravity-resolve-fork-target', async (params: any) => {
            const { sessionId, text, createdAt } = params || {};
            if (!sessionId || typeof sessionId !== 'string') throw new Error('sessionId is required');
            if (typeof text !== 'string') throw new Error('text is required');
            const message = resolveSessionUserMessage(readAntigravitySessionUserMessages(sessionId), { text, createdAt });
            return { message: message ? { uuid: message.uuid, timestamp: message.timestamp, index: message.index } : null };
        });

        this.rpcHandlerManager.registerHandler('antigravity-session-user-message', async (params: any) => {
            const { sessionId, uuid } = params || {};
            if (!sessionId || typeof sessionId !== 'string') throw new Error('sessionId is required');
            if (!uuid || typeof uuid !== 'string') throw new Error('uuid is required');
            return { message: readAntigravitySessionUserMessages(sessionId).find((message) => message.uuid === uuid) ?? null };
        });

        // Copy a Qoder conversation up to a user message, for the duplicate feature
        this.rpcHandlerManager.registerHandler('qoder-duplicate-session', async (params: any) => {
            const { sessionId, directory, truncateBeforeUuid } = params || {};
            if (!sessionId || typeof sessionId !== 'string' || !directory || typeof directory !== 'string') {
                throw new Error('sessionId and directory are required');
            }
            if (!truncateBeforeUuid || typeof truncateBeforeUuid !== 'string') {
                throw new Error('truncateBeforeUuid is required');
            }
            const build = requestedQoderBuild(params);
            try {
                return { success: true, newSessionId: await duplicateQoderSession(sessionId, directory, truncateBeforeUuid, build) };
            } catch (error) {
                return { success: false, errorMessage: error instanceof Error ? error.message : String(error) };
            } finally {
                this.qoderCaches[build].invalidate();
            }
        });

        // Qoder keeps Claude Code's transcript format, so Claude's readers serve it from Qoder's directory
        this.rpcHandlerManager.registerHandler('qoder-list-sessions', async (params: any) => {
            const offset = typeof params?.offset === 'number' && params.offset >= 0 ? Math.floor(params.offset) : 0;
            const limit = typeof params?.limit === 'number' && params.limit > 0 ? Math.floor(params.limit) : 50;
            const query = typeof params?.query === 'string' ? params.query : undefined;
            const waitForRefresh = params?.waitForRefresh === true;
            return this.qoderCaches[requestedQoderBuild(params)].list({ offset, limit, query, waitForRefresh });
        });

        this.rpcHandlerManager.registerHandler('qoder-session-preview', async (params: any) => {
            const { sessionId, limit = 10 } = params || {};
            if (!sessionId || typeof sessionId !== 'string') {
                throw new Error('sessionId is required');
            }
            const store = qoderTranscriptStore(requestedQoderBuild(params));
            const projectId = await findClaudeProjectId(sessionId, store);
            if (!projectId) {
                return { messages: [] };
            }
            const messageLimit = typeof limit === 'number' && limit > 0 ? Math.min(Math.floor(limit), 50) : 10;
            return { messages: await getClaudeSessionPreview(projectId, sessionId, messageLimit, store) };
        });

        this.rpcHandlerManager.registerHandler('qoder-session-user-messages', async (params: any) => {
            const { sessionId, limit = 100, beforeIndex, preview } = params || {};
            if (!sessionId || typeof sessionId !== 'string') {
                throw new Error('sessionId is required');
            }
            const messageLimit = typeof limit === 'number' && limit > 0 ? Math.min(Math.floor(limit), 100) : 100;
            return paginateSessionUserMessages(await readAllQoderSessionUserMessages(sessionId, requestedQoderBuild(params)), messageLimit, beforeIndex, preview === true);
        });

        this.rpcHandlerManager.registerHandler('qoder-resolve-fork-target', async (params: any) => {
            const { sessionId, text, createdAt } = params || {};
            if (!sessionId || typeof sessionId !== 'string') throw new Error('sessionId is required');
            if (typeof text !== 'string') throw new Error('text is required');
            const message = resolveSessionUserMessage(await readAllQoderSessionUserMessages(sessionId, requestedQoderBuild(params)), { text, createdAt });
            return { message: message ? { uuid: message.uuid, timestamp: message.timestamp, index: message.index } : null };
        });

        this.rpcHandlerManager.registerHandler('qoder-session-user-message', async (params: any) => {
            const { sessionId, uuid } = params || {};
            if (!sessionId || typeof sessionId !== 'string') throw new Error('sessionId is required');
            if (!uuid || typeof uuid !== 'string') throw new Error('uuid is required');
            const messages = await readAllQoderSessionUserMessages(sessionId, requestedQoderBuild(params));
            return { message: messages.find((message) => message.uuid === uuid) ?? null };
        });

        // The models an agent offers on this machine, as its CLI lists them, for the app's model pickers.
        // Every agent answers the same way (see agentModels/listAgentModels).
        const listModels = async (agent: unknown, options?: { forceRefresh?: boolean }) => {
            try {
                if (!isModelListingAgent(agent as string)) throw new Error(`Unknown agent: ${agent}`);
                return { success: true, models: await listAgentModels(agent as ModelListingAgent, options) };
            } catch (error) {
                return { success: false, errorMessage: error instanceof Error ? error.message : String(error) };
            }
        };
        this.rpcHandlerManager.registerHandler('agent-list-models', (params: any) => listModels(params?.agent, { forceRefresh: params?.refresh === true }));
        // What older apps ask for Qoder's and Antigravity's models.
        this.rpcHandlerManager.registerHandler('qoder-list-models', (params: any) => listModels(requestedQoderBuild(params) === 'cn' ? 'qodercn' : 'qoder'));
        this.rpcHandlerManager.registerHandler('antigravity-list-models', () => listModels('antigravity'));

        // Qoder's descriptions for its models: `cache` answers at once from what qodercli
        // last downloaded, `latest` downloads the current text bundle.
        this.rpcHandlerManager.registerHandler('qoder-model-descriptions', async (params: any) => {
            try {
                const build = requestedQoderBuild(params);
                const descriptions = params?.source === 'latest'
                    ? await fetchLatestQoderModelDescriptions(build)
                    : await readCachedQoderModelDescriptions(build);
                return { success: !!descriptions, descriptions };
            } catch (error) {
                return { success: false, errorMessage: error instanceof Error ? error.message : String(error) };
            }
        });

        // --- Codex session handlers ---

        this.rpcHandlerManager.registerHandler('codex-archive-session', async (params: unknown) => {
            const request = params as { sessionId?: unknown; nativeSessionId?: unknown } | null;
            if (!request || typeof request.sessionId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(request.sessionId)) {
                throw new Error('sessionId is required');
            }
            if (request.nativeSessionId !== undefined && typeof request.nativeSessionId !== 'string') {
                throw new Error('nativeSessionId must be a string');
            }
            const sessionId = request.sessionId;
            const nativeSessionId = request.nativeSessionId as string | undefined;
            return this.codexArchiveLock.inLock(async () => {
                try { return await executeSessionArchive({ sessionId, nativeSessionId }); }
                finally { this.codexCache.invalidate(); }
            });
        });

        // Get user messages from a Codex session JSONL
        this.rpcHandlerManager.registerHandler('codex-session-user-messages', async (params: any) => {
            const { codexSessionId, limit = 100, beforeIndex } = params || {};
            if (!codexSessionId || typeof codexSessionId !== 'string') {
                throw new Error('codexSessionId is required');
            }
            const messageLimit = typeof limit === 'number' && limit > 0 ? Math.min(Math.floor(limit), 100) : 100;
            const allMessages = await readAllCodexSessionUserMessages(codexSessionId);
            return paginateSessionUserMessages(allMessages, messageLimit, beforeIndex);
        });

        this.rpcHandlerManager.registerHandler('codex-resolve-fork-target', async (params: any) => {
            const { codexSessionId, text, createdAt } = params || {};
            if (!codexSessionId || typeof codexSessionId !== 'string') throw new Error('codexSessionId is required');
            if (typeof text !== 'string') throw new Error('text is required');
            const messages = await readAllCodexSessionUserMessages(codexSessionId);
            const message = resolveSessionUserMessage(messages, { text, createdAt });
            return { message: message ? { uuid: message.uuid, timestamp: message.timestamp, index: message.index } : null };
        });

        this.rpcHandlerManager.registerHandler('codex-session-user-message', async (params: any) => {
            const { codexSessionId, uuid } = params || {};
            if (!codexSessionId || typeof codexSessionId !== 'string') throw new Error('codexSessionId is required');
            if (!uuid || typeof uuid !== 'string') throw new Error('uuid is required');
            const messages = await readAllCodexSessionUserMessages(codexSessionId);
            return { message: messages.find((message) => message.uuid === uuid) ?? null };
        });

        // Fork and truncate a Codex session for duplicate
        this.rpcHandlerManager.registerHandler('codex-duplicate-session', async (params: any) => {
            const { codexSessionId, truncateBeforeUuid, borrowArchived } = params || {};
            if (!codexSessionId || typeof codexSessionId !== 'string') {
                throw new Error('codexSessionId is required');
            }
            if (!truncateBeforeUuid || typeof truncateBeforeUuid !== 'string') {
                throw new Error('truncateBeforeUuid is required');
            }
            return this.codexArchiveLock.inLock(async () => {
                try { return await forkAndTruncateCodexSession(codexSessionId, truncateBeforeUuid, borrowArchived === true ? 'borrow' : 'reject'); }
                finally { this.codexCache.invalidate(); }
            });
        });

        // Fork a Codex session without truncation (resume)
        this.rpcHandlerManager.registerHandler('codex-fork-session', async (params: any) => {
            const { codexSessionId } = params || {};
            if (!codexSessionId || typeof codexSessionId !== 'string') {
                throw new Error('codexSessionId is required');
            }
            return this.codexArchiveLock.inLock(async () => {
                const archived = params.borrowArchived === true ? 'borrow' : params.restoreArchived === true ? 'restore' : 'reject';
                try { return await forkCodexSession(codexSessionId, archived); }
                finally { this.codexCache.invalidate(); }
            });
        });

        // --- Gemini session listing & preview ---

        this.rpcHandlerManager.registerHandler('gemini-list-sessions', async (params: any) => {
            const offset = typeof params?.offset === 'number' && params.offset >= 0 ? Math.floor(params.offset) : 0;
            const limit = typeof params?.limit === 'number' && params.limit > 0 ? Math.floor(params.limit) : 50;
            const query = typeof params?.query === 'string' ? params.query : undefined;
            const waitForRefresh = params?.waitForRefresh === true;
            return this.geminiCache.list({ offset, limit, query, waitForRefresh });
        });

        this.rpcHandlerManager.registerHandler('gemini-session-preview', async (params: any) => {
            const { sessionId, limit = 10 } = params || {};
            if (!sessionId || typeof sessionId !== 'string') {
                throw new Error('sessionId is required');
            }
            const messageLimit = typeof limit === 'number' && limit > 0 ? Math.min(Math.floor(limit), 50) : 10;
            const messages = await getGeminiSessionPreview(sessionId, messageLimit);
            return { messages };
        });

        // --- Codex session listing & preview ---

        this.rpcHandlerManager.registerHandler('codex-list-sessions', async (params: any) => {
            const offset = typeof params?.offset === 'number' && params.offset >= 0 ? Math.floor(params.offset) : 0;
            const limit = typeof params?.limit === 'number' && params.limit > 0 ? Math.floor(params.limit) : 50;
            const query = typeof params?.query === 'string' ? params.query : undefined;
            const waitForRefresh = params?.waitForRefresh === true;
            return this.codexCache.list({ offset, limit, query, waitForRefresh });
        });

        this.rpcHandlerManager.registerHandler('codex-session-preview', async (params: any) => {
            const { codexSessionId, limit = 10 } = params || {};
            if (!codexSessionId || typeof codexSessionId !== 'string') {
                throw new Error('codexSessionId is required');
            }
            const messageLimit = typeof limit === 'number' && limit > 0 ? Math.min(Math.floor(limit), 50) : 10;
            const messages = await getCodexSessionPreview(codexSessionId, messageLimit);
            return { messages };
        });
    }

    /**
     * Update machine metadata
     * Currently unused, changes from the mobile client are more likely
     * for example to set a custom name.
     */
    async updateMachineMetadata(handler: (metadata: MachineMetadata | null) => MachineMetadata): Promise<void> {
        await backoff(async () => {
            const updated = handler(this.machine.metadata);

            const answer = await this.socket.emitWithAck('machine-update-metadata', {
                machineId: this.machine.id,
                metadata: encodeBase64(encrypt(this.machine.encryptionKey, this.machine.encryptionVariant, updated)),
                expectedVersion: this.machine.metadataVersion
            });

            if (answer.result === 'success') {
                this.machine.metadata = decrypt(this.machine.encryptionKey, this.machine.encryptionVariant, decodeBase64(answer.metadata));
                this.machine.metadataVersion = answer.version;
                logger.debug('[API MACHINE] Metadata updated successfully');
            } else if (answer.result === 'version-mismatch') {
                if (answer.version > this.machine.metadataVersion) {
                    this.machine.metadataVersion = answer.version;
                    this.machine.metadata = decrypt(this.machine.encryptionKey, this.machine.encryptionVariant, decodeBase64(answer.metadata));
                }
                throw new Error('Metadata version mismatch'); // Triggers retry
            }
        });
    }

    /**
     * Update daemon state (runtime info) - similar to session updateAgentState
     * Simplified without lock - relies on backoff for retry
     */
    async updateDaemonState(handler: (state: DaemonState | null) => DaemonState): Promise<void> {
        await backoff(async () => {
            const updated = handler(this.machine.daemonState);

            const answer = await this.socket.emitWithAck('machine-update-state', {
                machineId: this.machine.id,
                daemonState: encodeBase64(encrypt(this.machine.encryptionKey, this.machine.encryptionVariant, updated)),
                expectedVersion: this.machine.daemonStateVersion
            });

            if (answer.result === 'success') {
                this.machine.daemonState = decrypt(this.machine.encryptionKey, this.machine.encryptionVariant, decodeBase64(answer.daemonState));
                this.machine.daemonStateVersion = answer.version;
                logger.debug('[API MACHINE] Daemon state updated successfully');
            } else if (answer.result === 'version-mismatch') {
                if (answer.version > this.machine.daemonStateVersion) {
                    this.machine.daemonStateVersion = answer.version;
                    this.machine.daemonState = decrypt(this.machine.encryptionKey, this.machine.encryptionVariant, decodeBase64(answer.daemonState));
                }
                throw new Error('Daemon state version mismatch'); // Triggers retry
            }
        });
    }

    connect() {
        const serverUrl = configuration.serverUrl.replace(/^http/, 'ws');
        logger.debug(`[API MACHINE] Connecting to ${serverUrl}`);

        this.socket = io(serverUrl, {
            transports: ['websocket'],
            auth: {
                token: this.token,
                clientType: 'machine-scoped' as const,
                machineId: this.machine.id
            },
            path: '/v1/updates',
            reconnection: true,
            reconnectionDelay: 1000,
            reconnectionDelayMax: 5000
        });

        this.socket.on('connect', () => {
            logger.debug('[API MACHINE] Connected to server');

            // Update daemon state to running
            // We need to override previous state because the daemon (this process)
            // has restarted with new PID & port
            this.updateDaemonState((state) => ({
                ...state,
                status: 'running',
                pid: process.pid,
                httpPort: this.machine.daemonState?.httpPort,
                startedAt: Date.now()
            }));


            // Register all handlers
            this.rpcHandlerManager.onSocketConnect(this.socket);

            // Start keep-alive
            this.startKeepAlive();

            void this.orchestratorReconcile?.().catch((error) => {
                logger.debug('[API MACHINE] Failed to reconcile orchestrator executions', error);
            });
        });

        this.socket.on('disconnect', () => {
            logger.debug('[API MACHINE] Disconnected from server');
            this.rpcHandlerManager.onSocketDisconnect();
            this.stopKeepAlive();
            try {
                this.emulatorStreamDisconnectHandler?.();
            } catch (error) {
                logger.debug('[API MACHINE] Failed to reset emulator stream demand on disconnect', error);
            }
            try {
                this.computerStreamDisconnectHandler?.();
            } catch (error) {
                logger.debug('[API MACHINE] Failed to reset computer stream demand on disconnect', error);
            }
        });

        // Live emulator viewer demand gating (0 <-> N viewers + keyframe requests)
        this.socket.on(EMULATOR_STREAM_DEMAND_EVENT, (rawData: unknown) => {
            this.handleEmulatorStreamDemand(rawData);
        });

        // Fast one-way E2EE emulator input events (touch, scroll, key, text, button)
        this.socket.on(EMULATOR_INPUT_EVENT, (rawData: unknown) => {
            this.handleEmulatorInput(rawData);
        });

        // WebRTC DataChannel signaling for P2P direct emulator streaming (offer / ICE / close)
        this.socket.on(EMULATOR_RTC_SIGNAL_EVENT, (rawData: unknown) => {
            this.handleEmulatorRtcSignal(rawData);
        });

        // Live computer desktop viewer demand gating (0 <-> N viewers + keyframe requests)
        this.socket.on(COMPUTER_STREAM_DEMAND_EVENT, (rawData: unknown) => {
            this.handleComputerStreamDemand(rawData);
        });

        // Fast one-way E2EE computer input events (mouse / wheel / drag / keyboard)
        this.socket.on(COMPUTER_INPUT_EVENT, (rawData: unknown) => {
            this.handleComputerInput(rawData);
        });

        // WebRTC DataChannel signaling for P2P direct desktop streaming (offer / ICE / close)
        this.socket.on(COMPUTER_RTC_SIGNAL_EVENT, (rawData: unknown) => {
            this.handleComputerRtcSignal(rawData);
        });

        // WebRTC DataChannel signaling for P2P direct terminal sessions (offer / ICE / close)
        this.socket.on(TERMINAL_RTC_SIGNAL_EVENT, (rawData: unknown) => {
            this.handleTerminalRtcSignal(rawData);
        });

        // Server-initiated wake of a hibernated session (bypasses E2E RPC envelope since server has no E2E key)
        this.socket.on('wake-hibernated-session', async (data: { sessionId?: string }, callback?: (res: { ok: boolean; reason?: string; error?: string }) => void) => {
            const sessionId = typeof data?.sessionId === 'string' ? data.sessionId.trim() : '';
            if (!sessionId || !this.wakeHibernatedSessionHandler) {
                callback?.({ ok: false, reason: 'unsupported' });
                return;
            }
            try {
                const res = await this.withInPlaceSessionLock(sessionId, () => this.wakeHibernatedSessionHandler!(sessionId));
                callback?.(res);
            } catch (error) {
                callback?.({
                    ok: false,
                    reason: 'wake_failed',
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        });

        // Server-initiated cleanup of local hibernation snapshot when a session is archived/deleted
        this.socket.on('delete-hibernated-snapshot', (data: { sessionId?: string }) => {
            const sessionId = typeof data?.sessionId === 'string' ? data.sessionId.trim() : '';
            if (sessionId) {
                deleteHibernatedSessionSnapshot(sessionId);
            }
        });

        // Single consolidated RPC handler
        this.socket.on('rpc-request', async (data: { method: string, params: string }, callback: (response: string) => void) => {
            logger.debugLargeJson(`[API MACHINE] Received RPC request:`, data);
            callback(await this.rpcHandlerManager.handleRequest(data));
        });

        // Handle update events from server
        this.socket.on('update', (data: Update) => {
            // Machine clients should only care about machine updates
            if (data.body.t === 'update-machine' && (data.body as UpdateMachineBody).machineId === this.machine.id) {
                // Handle machine metadata or daemon state updates from other clients (e.g., mobile app)
                const update = data.body as UpdateMachineBody;

                if (update.metadata) {
                    logger.debug('[API MACHINE] Received external metadata update');
                    this.machine.metadata = decrypt(this.machine.encryptionKey, this.machine.encryptionVariant, decodeBase64(update.metadata.value));
                    this.machine.metadataVersion = update.metadata.version;
                }

                if (update.daemonState) {
                    logger.debug('[API MACHINE] Received external daemon state update');
                    this.machine.daemonState = decrypt(this.machine.encryptionKey, this.machine.encryptionVariant, decodeBase64(update.daemonState.value));
                    this.machine.daemonStateVersion = update.daemonState.version;
                }
            } else {
                logger.debug(`[API MACHINE] Received unknown update type: ${(data.body as any).t}`);
            }
        });

        this.socket.on('connect_error', (error) => {
            logger.debug(`[API MACHINE] Connection error: ${error.message}`);
        });

        this.socket.io.on('error', (error: any) => {
            logger.debug('[API MACHINE] Socket error:', error);
        });
    }

    private startKeepAlive() {
        this.stopKeepAlive();
        this.keepAliveInterval = setInterval(() => {
            const payload = {
                machineId: this.machine.id,
                time: Date.now()
            };
            if (isDebug()) {
                logger.debugLargeJson(`[API MACHINE] Emitting machine-alive`, payload);
            }
            this.socket.emit('machine-alive', payload);
        }, 20000);
        logger.debug('[API MACHINE] Keep-alive started (20s interval)');
    }

    private stopKeepAlive() {
        if (this.keepAliveInterval) {
            clearInterval(this.keepAliveInterval);
            this.keepAliveInterval = null;
            logger.debug('[API MACHINE] Keep-alive stopped');
        }
    }

    onTerminalFrame(listener: (frame: TerminalFrame) => void): () => void {
        this.terminalFrameListeners.add(listener);
        return () => {
            this.terminalFrameListeners.delete(listener);
        };
    }

    /**
     * E2EE-encrypts an outbound `EmulatorStreamPacket` with the machine key.
     */
    encryptEmulatorPacket(outbound: EmulatorOutboundStreamPacket): EmulatorEncryptedFrame {
        return {
            deviceId: outbound.deviceId,
            seq: outbound.seq,
            codec: outbound.codec,
            ...(outbound.keyFrame !== undefined ? { keyFrame: outbound.keyFrame } : {}),
            ...(outbound.config !== undefined ? { config: outbound.config } : {}),
            payload: encodeBase64(
                encrypt(this.machine.encryptionKey, this.machine.encryptionVariant, outbound.packet),
            ),
        };
    }

    /**
     * E2EE-encrypts an outbound `EmulatorStreamPacket` with the machine key and dispatches
     * it to optional LAN/loopback direct subscribers and/or the cloud relay Socket.IO transport.
     *
     * When `sendToRelay` is `false` (e.g. all active viewers are connected over LAN direct WS),
     * zero bytes are emitted to the cloud relay socket.
     */
    sendEmulatorPacket(
        outbound: EmulatorOutboundStreamPacket,
        options?: {
            sendToRelay?: boolean;
            onEncryptedFrame?: (frame: EmulatorRelayedFrame) => void;
        },
    ): void {
        const sendToRelay = options?.sendToRelay ?? true;
        const hasDirectConsumer = typeof options?.onEncryptedFrame === 'function';
        const canEmitRelay = sendToRelay && Boolean(this.socket?.connected);
        if (!canEmitRelay && !hasDirectConsumer) {
            return;
        }
        const encryptedFrame = this.encryptEmulatorPacket(outbound);
        if (hasDirectConsumer) {
            options.onEncryptedFrame!({
                ...encryptedFrame,
                machineId: this.machine.id,
            });
        }
        if (canEmitRelay) {
            this.socket.emit(EMULATOR_FRAME_EVENT, encryptedFrame);
        }
    }

    /** Returns true when the underlying Socket.IO WebSocket write buffer is congested. */
    isEmulatorStreamBackpressured(): boolean {
        if (!this.socket?.connected) {
            return false;
        }
        const engine = (this.socket.io as unknown as {
            engine?: { transport?: { ws?: { bufferedAmount?: number } } };
        })?.engine;
        const bufferedAmount = engine?.transport?.ws?.bufferedAmount;
        return typeof bufferedAmount === 'number' && bufferedAmount > EMULATOR_STREAM_HIGH_WATER_BYTES;
    }

    /** Validates and dispatches an incoming `emulator-stream-demand` event from the server. */
    handleEmulatorStreamDemand(rawData: unknown): void {
        const parsed = EmulatorStreamDemandSchema.safeParse(rawData);
        if (!parsed.success) {
            logger.debug('[API MACHINE] Ignoring invalid emulator-stream-demand payload', parsed.error.message);
            return;
        }
        try {
            this.emulatorStreamDemandHandler?.(parsed.data);
        } catch (error) {
            logger.debug('[API MACHINE] Failed to handle emulator-stream-demand', error);
        }
    }

    /** Validates, E2EE-decrypts, and dispatches an incoming `emulator-input` event from the server. */
    handleEmulatorInput(rawData: unknown): void {
        const parsedEnvelope = EmulatorDaemonInputSchema.safeParse(rawData);
        if (!parsedEnvelope.success) {
            logger.debug('[API MACHINE] Ignoring invalid emulator-input envelope', parsedEnvelope.error.message);
            return;
        }
        const handler = this.emulatorStreamInputHandler;
        if (!handler) {
            return;
        }
        let decrypted: unknown;
        try {
            decrypted = decrypt(
                this.machine.encryptionKey,
                this.machine.encryptionVariant,
                decodeBase64(parsedEnvelope.data.payload),
            );
        } catch (error) {
            logger.debug('[API MACHINE] Failed to decrypt emulator-input payload', error);
            return;
        }
        if (decrypted === null || decrypted === undefined) {
            logger.debug('[API MACHINE] Failed to decrypt emulator-input payload');
            return;
        }
        const parsedEvent = EmulatorStreamInputEventSchema.safeParse(decrypted);
        if (!parsedEvent.success) {
            logger.debug('[API MACHINE] Ignoring invalid decrypted emulator-input event', parsedEvent.error.message);
            return;
        }
        void Promise.resolve(handler(parsedEnvelope.data.deviceId, parsedEvent.data)).catch((error) => {
            logger.debug('[API MACHINE] Failed to dispatch emulator-input event', error);
        });
    }

    /** Validates and dispatches an incoming `emulator-rtc-signal` event from the server. */
    handleEmulatorRtcSignal(rawData: unknown): void {
        const parsed = EmulatorRtcDaemonSignalSchema.safeParse(rawData);
        if (!parsed.success) {
            logger.debug('[API MACHINE] Ignoring invalid emulator-rtc-signal payload', parsed.error.message);
            return;
        }
        const handler = this.emulatorRtcSignalHandler;
        if (!handler) {
            return;
        }
        void Promise.resolve(handler(parsed.data)).catch((error) => {
            logger.debug('[API MACHINE] Failed to handle emulator-rtc-signal', error);
        });
    }

    /** Emits an outbound `emulator-rtc-signal` envelope (`answer` / `ice` / `close`) to the server. */
    sendEmulatorRtcSignal(envelope: EmulatorRtcDaemonSignal): void {
        if (!this.socket?.connected) {
            return;
        }
        this.socket.emit(EMULATOR_RTC_SIGNAL_EVENT, envelope);
    }

    /** Validates and dispatches an incoming `terminal-rtc-signal` event from the server. */
    handleTerminalRtcSignal(rawData: unknown): void {
        const parsed = TerminalRtcDaemonSignalSchema.safeParse(rawData);
        if (!parsed.success) {
            logger.debug('[API MACHINE] Ignoring invalid terminal-rtc-signal payload', parsed.error.message);
            return;
        }
        const handler = this.terminalRtcSignalHandler;
        if (!handler) {
            return;
        }
        void Promise.resolve(handler(parsed.data)).catch((error) => {
            logger.debug('[API MACHINE] Failed to handle terminal-rtc-signal', error);
        });
    }

    /** Emits an outbound `terminal-rtc-signal` envelope (`answer` / `ice` / `close`) to the server. */
    sendTerminalRtcSignal(envelope: TerminalRtcDaemonSignal): void {
        if (!this.socket?.connected) {
            return;
        }
        this.socket.emit(TERMINAL_RTC_SIGNAL_EVENT, envelope);
    }

    /**
     * E2EE-encrypts an outbound `ComputerStreamPacket` with the machine key.
     */
    encryptComputerPacket(outbound: ComputerOutboundStreamPacket): ComputerEncryptedFrame {
        return {
            targetKey: outbound.targetKey,
            seq: outbound.seq,
            codec: outbound.codec,
            ...(outbound.keyFrame !== undefined ? { keyFrame: outbound.keyFrame } : {}),
            ...(outbound.config !== undefined ? { config: outbound.config } : {}),
            payload: encodeBase64(
                encrypt(this.machine.encryptionKey, this.machine.encryptionVariant, outbound.packet),
            ),
        };
    }

    /**
     * E2EE-encrypts an outbound computer stream packet and dispatches it to optional
     * LAN/loopback/WebRTC direct subscribers and/or the cloud relay Socket.IO transport.
     * When `sendToRelay` is false, zero bytes are emitted to the cloud relay socket.
     */
    sendComputerPacket(
        outbound: ComputerOutboundStreamPacket,
        options?: {
            sendToRelay?: boolean;
            onEncryptedFrame?: (frame: ComputerRelayedFrame) => void;
        },
    ): void {
        const sendToRelay = options?.sendToRelay ?? true;
        const hasDirectConsumer = typeof options?.onEncryptedFrame === 'function';
        const canEmitRelay = sendToRelay && Boolean(this.socket?.connected);
        if (!canEmitRelay && !hasDirectConsumer) {
            return;
        }
        const encryptedFrame = this.encryptComputerPacket(outbound);
        if (hasDirectConsumer) {
            options.onEncryptedFrame!({
                ...encryptedFrame,
                machineId: this.machine.id,
            });
        }
        if (canEmitRelay) {
            this.socket.emit(COMPUTER_FRAME_EVENT, encryptedFrame);
        }
    }

    /** Returns true when the underlying Socket.IO WebSocket write buffer is congested. */
    isComputerStreamBackpressured(): boolean {
        if (!this.socket?.connected) {
            return false;
        }
        const engine = (this.socket.io as unknown as {
            engine?: { transport?: { ws?: { bufferedAmount?: number } } };
        })?.engine;
        const bufferedAmount = engine?.transport?.ws?.bufferedAmount;
        return typeof bufferedAmount === 'number' && bufferedAmount > COMPUTER_STREAM_HIGH_WATER_BYTES;
    }

    /** Validates and dispatches an incoming `computer-stream-demand` event from the server. */
    handleComputerStreamDemand(rawData: unknown): void {
        const parsed = ComputerStreamDemandSchema.safeParse(rawData);
        if (!parsed.success) {
            logger.debug('[API MACHINE] Ignoring invalid computer-stream-demand payload', parsed.error.message);
            return;
        }
        try {
            this.computerStreamDemandHandler?.(parsed.data);
        } catch (error) {
            logger.debug('[API MACHINE] Failed to handle computer-stream-demand', error);
        }
    }

    /** Validates, E2EE-decrypts, and dispatches an incoming `computer-input` event from the server. */
    handleComputerInput(rawData: unknown): void {
        const parsedEnvelope = ComputerDaemonInputSchema.safeParse(rawData);
        if (!parsedEnvelope.success) {
            logger.debug('[API MACHINE] Ignoring invalid computer-input envelope', parsedEnvelope.error.message);
            return;
        }
        const handler = this.computerStreamInputHandler;
        if (!handler) {
            return;
        }
        let decrypted: unknown;
        try {
            decrypted = decrypt(
                this.machine.encryptionKey,
                this.machine.encryptionVariant,
                decodeBase64(parsedEnvelope.data.payload),
            );
        } catch (error) {
            logger.debug('[API MACHINE] Failed to decrypt computer-input payload', error);
            return;
        }
        if (decrypted === null || decrypted === undefined) {
            logger.debug('[API MACHINE] Failed to decrypt computer-input payload');
            return;
        }
        const parsedEvent = ComputerStreamInputEventSchema.safeParse(decrypted);
        if (!parsedEvent.success) {
            logger.debug('[API MACHINE] Ignoring invalid decrypted computer-input event', parsedEvent.error.message);
            return;
        }
        void Promise.resolve(handler(parsedEnvelope.data.targetKey, parsedEvent.data)).catch((error) => {
            logger.debug('[API MACHINE] Failed to dispatch computer-input event', error);
        });
    }

    /** Validates and dispatches an incoming `computer-rtc-signal` event from the server. */
    handleComputerRtcSignal(rawData: unknown): void {
        const parsed = ComputerRtcDaemonSignalSchema.safeParse(rawData);
        if (!parsed.success) {
            logger.debug('[API MACHINE] Ignoring invalid computer-rtc-signal payload', parsed.error.message);
            return;
        }
        const handler = this.computerRtcSignalHandler;
        if (!handler) {
            return;
        }
        void Promise.resolve(handler(parsed.data)).catch((error) => {
            logger.debug('[API MACHINE] Failed to handle computer-rtc-signal', error);
        });
    }

    /** Emits an outbound `computer-rtc-signal` envelope (`answer` / `ice` / `close`) to the server. */
    sendComputerRtcSignal(envelope: ComputerRtcDaemonSignal): void {
        if (!this.socket?.connected) {
            return;
        }
        this.socket.emit(COMPUTER_RTC_SIGNAL_EVENT, envelope);
    }

    /** Runs an encrypted call that reached the daemon over loopback instead of the server. */
    handleLocalRequest(method: string, params: string): Promise<unknown> {
        return this.rpcHandlerManager.handleRequest({ method: `${this.machine.id}:${method}`, params });
    }

    /**
     * Dispatches an emulator control request to another machine on the same account via
     * account-key-sealed `emulator-peer-control` RPC, transparently falling back to local
     * execution when `targetMachineRef` resolves to this machine.
     */
    async callRemoteEmulatorControl(
        targetMachineRef: string,
        request: EmulatorControlRequest,
        timeoutMs?: number,
    ): Promise<EmulatorControlResponse> {
        const ref = targetMachineRef.trim();
        const refLower = ref.toLowerCase();
        const localDisplayName = this.machine.metadata?.displayName?.trim();
        const localHost = this.machine.metadata?.host?.trim();

        const isDirectLocal =
            !ref ||
            refLower === 'current' ||
            refLower === 'local' ||
            ref === this.machine.id ||
            (localDisplayName !== undefined && localDisplayName.toLowerCase() === refLower) ||
            (localHost !== undefined && localHost.toLowerCase() === refLower);

        if (isDirectLocal) {
            if (!this.emulatorControlHandler) {
                return {
                    ok: false,
                    code: 'unavailable',
                    error: 'Emulator control is not enabled on this daemon.',
                };
            }
            return this.emulatorControlHandler(request);
        }

        if (!this.loadAccountKeyHandler) {
            return {
                ok: false,
                code: 'unavailable',
                error: 'Account encryption key loader is not configured on this daemon.',
            };
        }

        let machines: OrchestratorContextMachine[];
        try {
            const contextRes = await fetch(`${configuration.serverUrl}/v1/orchestrator/context`, {
                method: 'GET',
                headers: {
                    Authorization: `Bearer ${this.token}`,
                },
                signal: AbortSignal.timeout(REMOTE_EMULATOR_CONTEXT_TIMEOUT_MS),
            });
            if (!contextRes.ok) {
                return {
                    ok: false,
                    code: 'unavailable',
                    error: `Failed to resolve target machine "${ref}" (server returned HTTP ${contextRes.status}).`,
                };
            }
            const body = (await contextRes.json()) as {
                ok?: boolean;
                data?: { machines?: unknown };
            };
            const rawMachines = body?.data?.machines;
            if (!Array.isArray(rawMachines)) {
                return {
                    ok: false,
                    code: 'unavailable',
                    error: 'Server returned an unexpected response from /v1/orchestrator/context.',
                };
            }
            machines = rawMachines.filter(
                (item): item is OrchestratorContextMachine =>
                    Boolean(item && typeof item === 'object' && typeof (item as { machineId?: unknown }).machineId === 'string'),
            );
        } catch (error) {
            const isTimeout = error instanceof Error && error.name === 'TimeoutError';
            return {
                ok: false,
                code: isTimeout ? 'timeout' : 'unavailable',
                error: `Failed to fetch machines from Happy server: ${error instanceof Error ? error.message : String(error)}`,
            };
        }

        const resolved = resolveRemoteEmulatorMachine(ref, machines, this.machine.id);
        if (!resolved.ok) {
            return {
                ok: false,
                code: resolved.code,
                error: resolved.error,
            };
        }

        if (resolved.isSelf) {
            if (!this.emulatorControlHandler) {
                return {
                    ok: false,
                    code: 'unavailable',
                    error: 'Emulator control is not enabled on this daemon.',
                };
            }
            return this.emulatorControlHandler(request);
        }

        if (!this.socket?.connected) {
            return {
                ok: false,
                code: 'unavailable',
                error: 'Local Happy daemon is not connected to the Happy server.',
            };
        }

        const targetMachineId = resolved.target.machineId;
        const targetLabel =
            resolved.target.name?.trim() ||
            resolved.target.hostname?.trim() ||
            resolved.target.host?.trim() ||
            targetMachineId;
        const effectiveTimeout =
            typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
                ? Math.floor(timeoutMs)
                : defaultRemoteEmulatorTimeoutMs(request);

        try {
            const accountKey = await this.loadAccountKeyHandler();
            const sealedReq = sealPeerPayload(
                { targetMachineId, request },
                accountKey,
                { purpose: 'emulator-peer-control', targetMachineId },
            );

            const rpcRes = await this.socket
                .timeout(effectiveTimeout)
                .emitWithAck('rpc-call', {
                    method: `${targetMachineId}:${EMULATOR_PEER_CONTROL_RPC}`,
                    params: sealedReq,
                });

            if (!rpcRes?.ok) {
                const errText = rpcRes?.error || 'Remote emulator RPC call failed';
                if (/RPC method not available|Method not found/i.test(errText)) {
                    return {
                        ok: false,
                        code: 'unavailable',
                        error: `Target machine "${targetLabel}" does not support remote emulator control yet (please update happy-cli and restart daemon on that machine).`,
                    };
                }
                return {
                    ok: false,
                    code: 'unavailable',
                    error: `Remote emulator control on "${targetLabel}" failed: ${errText}`,
                };
            }

            if (
                rpcRes.result &&
                typeof rpcRes.result === 'object' &&
                !('sealed' in rpcRes.result) &&
                typeof (rpcRes.result as { error?: unknown }).error === 'string'
            ) {
                const errText = (rpcRes.result as { error: string }).error;
                if (/RPC method not available|Method not found/i.test(errText)) {
                    return {
                        ok: false,
                        code: 'unavailable',
                        error: `Target machine "${targetLabel}" does not support remote emulator control yet (please update happy-cli and restart daemon on that machine).`,
                    };
                }
                return {
                    ok: false,
                    code: 'command_failed',
                    error: `Remote emulator control on "${targetLabel}" failed: ${errText}`,
                };
            }

            const opened = openPeerPayload<{ response: EmulatorControlResponse }>(
                rpcRes.result,
                accountKey,
                { purpose: 'session-peer-response' },
            );
            const parsed = EmulatorControlResponseSchema.safeParse(opened?.response);
            if (!parsed.success) {
                return {
                    ok: false,
                    code: 'internal_error',
                    error: `Received invalid emulator response from "${targetLabel}".`,
                };
            }
            return parsed.data;
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const isTimeout =
                (error instanceof Error && error.name === 'TimeoutError') ||
                /operation has timed out|timed out/i.test(message);
            return {
                ok: false,
                code: isTimeout ? 'timeout' : 'unavailable',
                error: isTimeout
                    ? `Remote emulator request "${request.action}" on "${targetLabel}" timed out after ${effectiveTimeout}ms.`
                    : `Remote emulator control on "${targetLabel}" failed: ${message}`,
            };
        }
    }

    /**
     * Dispatches a computer control request to another machine on the same account via
     * account-key-sealed `computer-peer-control` RPC, transparently falling back to local
     * execution when `targetMachineRef` resolves to this machine.
     */
    async callRemoteComputerControl(
        targetMachineRef: string,
        request: ComputerControlRequest,
        timeoutMs?: number,
    ): Promise<ComputerControlResponse> {
        const ref = targetMachineRef.trim();
        const refLower = ref.toLowerCase();
        const localDisplayName = this.machine.metadata?.displayName?.trim();
        const localHost = this.machine.metadata?.host?.trim();

        const isDirectLocal =
            !ref ||
            refLower === 'current' ||
            refLower === 'local' ||
            ref === this.machine.id ||
            (localDisplayName !== undefined && localDisplayName.toLowerCase() === refLower) ||
            (localHost !== undefined && localHost.toLowerCase() === refLower);

        if (isDirectLocal) {
            if (!this.computerControlHandler) {
                return {
                    ok: false,
                    code: 'provider_unavailable',
                    error: 'Computer control is not enabled on this daemon.',
                };
            }
            return this.computerControlHandler(request);
        }

        if (!this.loadAccountKeyHandler) {
            return {
                ok: false,
                code: 'provider_unavailable',
                error: 'Account encryption key loader is not configured on this daemon.',
            };
        }

        let machines: OrchestratorContextMachine[];
        try {
            const contextRes = await fetch(`${configuration.serverUrl}/v1/orchestrator/context`, {
                method: 'GET',
                headers: {
                    Authorization: `Bearer ${this.token}`,
                },
                signal: AbortSignal.timeout(REMOTE_COMPUTER_CONTEXT_TIMEOUT_MS),
            });
            if (!contextRes.ok) {
                return {
                    ok: false,
                    code: 'provider_unavailable',
                    error: `Failed to resolve target machine "${ref}" (server returned HTTP ${contextRes.status}).`,
                };
            }
            const body = (await contextRes.json()) as {
                ok?: boolean;
                data?: { machines?: unknown };
            };
            const rawMachines = body?.data?.machines;
            if (!Array.isArray(rawMachines)) {
                return {
                    ok: false,
                    code: 'provider_unavailable',
                    error: 'Server returned an unexpected response from /v1/orchestrator/context.',
                };
            }
            machines = rawMachines.filter(
                (item): item is OrchestratorContextMachine =>
                    Boolean(item && typeof item === 'object' && typeof (item as { machineId?: unknown }).machineId === 'string'),
            );
        } catch (error) {
            const isTimeout = error instanceof Error && error.name === 'TimeoutError';
            return {
                ok: false,
                code: isTimeout ? 'action_timeout' : 'provider_unavailable',
                error: `Failed to fetch machines from Happy server: ${error instanceof Error ? error.message : String(error)}`,
            };
        }

        const resolved = resolveRemoteComputerMachine(ref, machines, this.machine.id);
        if (!resolved.ok) {
            return {
                ok: false,
                code:
                    resolved.code === 'invalid_request'
                        ? 'invalid_argument'
                        : 'provider_unavailable',
                error: resolved.error,
            };
        }

        if (resolved.isSelf) {
            if (!this.computerControlHandler) {
                return {
                    ok: false,
                    code: 'provider_unavailable',
                    error: 'Computer control is not enabled on this daemon.',
                };
            }
            return this.computerControlHandler(request);
        }

        if (!this.socket?.connected) {
            return {
                ok: false,
                code: 'provider_unavailable',
                error: 'Local Happy daemon is not connected to the Happy server.',
            };
        }

        const targetMachineId = resolved.target.machineId;
        const targetLabel =
            resolved.target.name?.trim() ||
            resolved.target.hostname?.trim() ||
            resolved.target.host?.trim() ||
            targetMachineId;
        const effectiveTimeout =
            typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
                ? Math.floor(timeoutMs)
                : defaultRemoteComputerTimeoutMs(request);

        try {
            const accountKey = await this.loadAccountKeyHandler();
            const sealedReq = sealPeerPayload(
                { targetMachineId, request },
                accountKey,
                { purpose: COMPUTER_PEER_PURPOSE, targetMachineId },
            );

            const rpcRes = await this.socket
                .timeout(effectiveTimeout)
                .emitWithAck('rpc-call', {
                    method: `${targetMachineId}:${COMPUTER_PEER_RPC_METHOD}`,
                    params: sealedReq,
                });

            if (!rpcRes?.ok) {
                const errText = rpcRes?.error || 'Remote computer RPC call failed';
                if (/RPC method not available|Method not found/i.test(errText)) {
                    return {
                        ok: false,
                        code: 'provider_unavailable',
                        error: `Target machine "${targetLabel}" does not support remote computer control yet (please update happy-cli and restart daemon on that machine).`,
                    };
                }
                return {
                    ok: false,
                    code: 'provider_unavailable',
                    error: `Remote computer control on "${targetLabel}" failed: ${errText}`,
                };
            }

            if (
                rpcRes.result &&
                typeof rpcRes.result === 'object' &&
                !('sealed' in rpcRes.result) &&
                typeof (rpcRes.result as { error?: unknown }).error === 'string'
            ) {
                const errText = (rpcRes.result as { error: string }).error;
                if (/RPC method not available|Method not found/i.test(errText)) {
                    return {
                        ok: false,
                        code: 'provider_unavailable',
                        error: `Target machine "${targetLabel}" does not support remote computer control yet (please update happy-cli and restart daemon on that machine).`,
                    };
                }
                return {
                    ok: false,
                    code: 'internal_error',
                    error: `Remote computer control on "${targetLabel}" failed: ${errText}`,
                };
            }

            const opened = openPeerPayload<{ response: ComputerControlResponse }>(
                rpcRes.result,
                accountKey,
                { purpose: 'session-peer-response' },
            );
            const parsed = ComputerControlResponseSchema.safeParse(opened?.response);
            if (!parsed.success) {
                return {
                    ok: false,
                    code: 'internal_error',
                    error: `Received invalid computer response from "${targetLabel}".`,
                };
            }
            return parsed.data;
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const isTimeout =
                (error instanceof Error && error.name === 'TimeoutError') ||
                /operation has timed out|timed out/i.test(message);
            return {
                ok: false,
                code: isTimeout ? 'action_timeout' : 'provider_unavailable',
                error: isTimeout
                    ? `Remote computer request "${request.action}" on "${targetLabel}" timed out after ${effectiveTimeout}ms.`
                    : `Remote computer control on "${targetLabel}" failed: ${message}`,
            };
        }
    }

    get terminalsLostOnRestart(): number {
        return this.terminalManager.terminalsLostOnRestart;
    }

    shutdown() {
        logger.debug('[API MACHINE] Shutting down');
        this.terminalManager?.stop();
        this.stopKeepAlive();
        if (this.socket) {
            this.socket.close();
            logger.debug('[API MACHINE] Socket closed');
        }
    }
}
