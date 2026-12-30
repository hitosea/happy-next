/**
 * Session operations for remote procedure calls
 * Provides strictly typed functions for all session-related RPC operations
 */

import { apiSocket } from './apiSocket';
import { sync } from './sync';
import { storage } from './storage';
import { SessionCapabilitiesSchema, type AgentCliStatus, type MachineMetadata, type Metadata, type SessionCapabilities } from './storageTypes';
import type { OpenFilePreviewRequest, OpenFilePreviewResponse, FilePreviewChunkResponse } from 'happy-wire';
import type { OpenFileDownloadRequest, OpenFileDownloadResponse } from 'happy-wire';
import type { OpenFileUploadRequest, OpenFileUploadResponse, FileUploadChunkResponse, CloseFileUploadResponse } from 'happy-wire';
import {
    AccountQuotaSnapshotSchema,
    AgentModelListSchema,
    GET_SESSION_USAGE_RPC,
    PROJECT_CONFIG_INSPECT_RPC,
    PROJECT_CONFIG_MUTATE_RPC,
    ProjectConfigInspectRequestSchema,
    ProjectConfigInspectResponseSchema,
    ProjectConfigMutateRequestSchema,
    ProjectConfigMutateResponseSchema,
    type AccountQuotaSnapshot,
    type AgentModel,
    type GetSessionUsageRequest,
    type ModelListingAgent,
    type ProjectConfigInspectRequest,
    type ProjectConfigInspectResponse,
    type ProjectConfigMutateAction,
    type ProjectConfigMutateErrorCode,
    type ProjectConfigMutateRequest,
    type UsageProvider,
} from 'happy-wire';
import type { AgentChoice, QoderBuild } from '@/utils/agentChoice';
import { buildAppendSystemPrompt } from './prompt/systemPrompt';
import {
    canUseSessionDaemon,
    resolveSessionPathForDaemon,
    shouldFallbackFromDaemonRpc,
} from './sessionDaemonRouting';

export interface SessionDaemonContext {
    machineId: string | null;
    sessionPath: string | null;
    session: { active: boolean; hibernated?: boolean; accessLevel?: 'view' | 'edit' | 'admin' } | null;
}

/**
 * Resolve whether an owner session can route lightweight filesystem/git RPCs through its
 * machine daemon without touching (or waking) the session's own CLI process.
 * On cold loads / deep-links, waits for `machinesSync` if the machine record or encryption
 * key is not yet in memory so we do not prematurely fall back to `sessionRPC`.
 */
export async function resolveSessionDaemonContext(sessionId: string): Promise<SessionDaemonContext> {
    let state = storage.getState();
    let ownSession = state.sessions[sessionId] ?? null;
    let session = ownSession ?? state.sharedSessions[sessionId] ?? null;
    const sessionPath = session?.metadata?.path ?? null;
    if (!ownSession || ownSession.accessLevel) {
        return { machineId: null, sessionPath, session };
    }
    const rawMachineId = ownSession.metadata?.machineId;
    if (
        rawMachineId &&
        (!state.machines?.[rawMachineId] || !sync.encryption?.getMachineEncryption(rawMachineId)) &&
        typeof sync.ensureMachineReady === 'function'
    ) {
        await sync.ensureMachineReady(rawMachineId).catch(() => false);
        state = storage.getState();
        ownSession = state.sessions[sessionId] ?? ownSession;
    }
    const machine = rawMachineId ? (state.machines?.[rawMachineId] ?? null) : null;
    const hasMachineEncryption = Boolean(rawMachineId && sync.encryption?.getMachineEncryption(rawMachineId));
    const machineId = canUseSessionDaemon({
        session: ownSession,
        machine,
        hasMachineEncryption,
    });
    return { machineId, sessionPath: ownSession?.metadata?.path ?? sessionPath, session: ownSession };
}

function canFallbackToSessionRpc(ctx: SessionDaemonContext): boolean {
    if (!ctx.session || ctx.session.accessLevel) {
        return true;
    }
    return Boolean(ctx.session.active && !ctx.session.hibernated);
}

export function createSessionFilePreviewRpc(sessionId: string, preferredMachineId?: string | null) {
    let activeMachineId: string | null = preferredMachineId ?? null;
    return {
        open: async (request: OpenFilePreviewRequest): Promise<OpenFilePreviewResponse> => {
            if (preferredMachineId) {
                activeMachineId = preferredMachineId;
                return machineOpenFilePreview(preferredMachineId, request);
            }
            const ctx = await resolveSessionDaemonContext(sessionId);
            const resolvedRepoPath = resolveSessionPathForDaemon(request.repoPath, ctx.sessionPath);
            if (ctx.machineId && resolvedRepoPath) {
                try {
                    const response = await machineOpenFilePreview(ctx.machineId, {
                        ...request,
                        repoPath: resolvedRepoPath,
                    });
                    if (typeof response?.success === 'boolean') {
                        activeMachineId = ctx.machineId;
                        return response;
                    }
                } catch (error) {
                    if (!shouldFallbackFromDaemonRpc(error, ctx.session)) {
                        throw error;
                    }
                }
            }
            if (!canFallbackToSessionRpc(ctx)) {
                return { success: false, code: 'unavailable', error: 'Machine daemon is offline' };
            }
            activeMachineId = null;
            return sessionOpenFilePreview(sessionId, request);
        },
        chunk: (token: string, offset: number) => activeMachineId
            ? machineReadFilePreviewChunk(activeMachineId, token, offset)
            : sessionReadFilePreviewChunk(sessionId, token, offset),
        close: (token: string) => activeMachineId
            ? machineCloseFilePreview(activeMachineId, token)
            : sessionCloseFilePreview(sessionId, token),
    };
}

export function createSessionFileDownloadRpc(sessionId: string, preferredMachineId?: string | null) {
    let activeMachineId: string | null = preferredMachineId ?? null;
    return {
        open: async (request: OpenFileDownloadRequest): Promise<OpenFileDownloadResponse> => {
            if (preferredMachineId) {
                activeMachineId = preferredMachineId;
                return machineOpenFileDownload(preferredMachineId, request);
            }
            const ctx = await resolveSessionDaemonContext(sessionId);
            const resolvedRepoPath = resolveSessionPathForDaemon(request.repoPath, ctx.sessionPath);
            if (ctx.machineId && resolvedRepoPath) {
                try {
                    const response = await machineOpenFileDownload(ctx.machineId, {
                        ...request,
                        repoPath: resolvedRepoPath,
                    });
                    if (typeof response?.success === 'boolean') {
                        activeMachineId = ctx.machineId;
                        return response;
                    }
                } catch (error) {
                    if (!shouldFallbackFromDaemonRpc(error, ctx.session)) {
                        throw error;
                    }
                }
            }
            if (!canFallbackToSessionRpc(ctx)) {
                return { success: false, code: 'unavailable', error: 'Machine daemon is offline' };
            }
            activeMachineId = null;
            return sessionOpenFileDownload(sessionId, request);
        },
        chunk: (token: string, offset: number) => activeMachineId
            ? machineReadFileDownloadChunk(activeMachineId, token, offset)
            : sessionReadFileDownloadChunk(sessionId, token, offset),
        close: (token: string) => activeMachineId
            ? machineCloseFileDownload(activeMachineId, token)
            : sessionCloseFileDownload(sessionId, token),
    };
}

export async function sessionOpenFileDownload(sessionId: string, request: OpenFileDownloadRequest) {
    return apiSocket.sessionRPC<OpenFileDownloadResponse, OpenFileDownloadRequest>(sessionId, 'openFileDownload', request, 65000);
}

export async function sessionReadFileDownloadChunk(sessionId: string, token: string, offset: number) {
    return apiSocket.sessionRPC<FilePreviewChunkResponse, { token: string; offset: number }>(sessionId, 'readFileDownloadChunk', { token, offset });
}

export async function sessionCloseFileDownload(sessionId: string, token: string) {
    return apiSocket.sessionRPC(sessionId, 'closeFileDownload', { token, offset: 0 });
}

export async function machineOpenFileDownload(machineId: string, request: OpenFileDownloadRequest) {
    return apiSocket.machineRPC<OpenFileDownloadResponse, OpenFileDownloadRequest>(machineId, 'openFileDownload', request, 65000);
}

export async function machineReadFileDownloadChunk(machineId: string, token: string, offset: number) {
    return apiSocket.machineRPC<FilePreviewChunkResponse, { token: string; offset: number }>(machineId, 'readFileDownloadChunk', { token, offset });
}

export async function machineCloseFileDownload(machineId: string, token: string) {
    return apiSocket.machineRPC(machineId, 'closeFileDownload', { token, offset: 0 });
}

export async function sessionOpenFileUpload(sessionId: string, request: OpenFileUploadRequest) {
    return apiSocket.sessionRPC<OpenFileUploadResponse, OpenFileUploadRequest>(sessionId, 'openFileUpload', request);
}

export async function sessionWriteFileUploadChunk(sessionId: string, token: string, offset: number, content: string) {
    return apiSocket.sessionRPC<FileUploadChunkResponse, { token: string; offset: number; content: string }>(sessionId, 'writeFileUploadChunk', { token, offset, content }, 65000);
}

export async function sessionCloseFileUpload(sessionId: string, token: string, commit: boolean) {
    return apiSocket.sessionRPC<CloseFileUploadResponse, { token: string; commit: boolean }>(sessionId, 'closeFileUpload', { token, commit });
}

export async function sessionOpenFilePreview(sessionId: string, request: OpenFilePreviewRequest) {
    return apiSocket.sessionRPC<OpenFilePreviewResponse, OpenFilePreviewRequest>(sessionId, 'openFilePreview', request, 65000);
}

export async function sessionReadFilePreviewChunk(sessionId: string, token: string, offset: number) {
    return apiSocket.sessionRPC<FilePreviewChunkResponse, { token: string; offset: number }>(sessionId, 'readFilePreviewChunk', { token, offset });
}

export async function sessionCloseFilePreview(sessionId: string, token: string) {
    return apiSocket.sessionRPC(sessionId, 'closeFilePreview', { token, offset: 0 });
}

/**
 * Query native account quota & usage from a live session via the `getSessionUsage` Session RPC.
 * Uses the CLI's 60s cache by default; pass `{ forceRefresh: true }` to bypass cache.
 */
export async function sessionGetUsage(
    sessionId: string,
    request: GetSessionUsageRequest = {},
    fallbackProvider: UsageProvider = 'claude',
    timeoutMs: number = 20_000,
): Promise<AccountQuotaSnapshot> {
    try {
        const raw = await apiSocket.sessionRPC<AccountQuotaSnapshot, GetSessionUsageRequest>(
            sessionId,
            GET_SESSION_USAGE_RPC,
            request,
            timeoutMs,
        );
        const parsed = AccountQuotaSnapshotSchema.safeParse(raw);
        if (parsed.success) {
            return parsed.data;
        }
        return {
            provider: fallbackProvider,
            windows: [],
            source: 'rpc',
            capability: 'live-pull',
            updatedAt: Date.now(),
            errorKind: 'failed',
            errorMessage: 'Received an unexpected quota payload from CLI.',
        };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const lower = message.toLowerCase();
        const errorKind = lower.includes('method not found')
            || lower.includes('not registered')
            || lower.includes('not available')
            ? 'cliTooOld'
            : 'failed';
        return {
            provider: fallbackProvider,
            windows: [],
            source: 'rpc',
            capability: 'live-pull',
            updatedAt: Date.now(),
            errorKind,
            errorMessage: message || 'Failed to query session usage.',
        };
    }
}

export async function machineOpenFilePreview(machineId: string, request: OpenFilePreviewRequest) {
    return apiSocket.machineRPC<OpenFilePreviewResponse, OpenFilePreviewRequest>(machineId, 'openFilePreview', request, 65000);
}

export async function machineReadFilePreviewChunk(machineId: string, token: string, offset: number) {
    return apiSocket.machineRPC<FilePreviewChunkResponse, { token: string; offset: number }>(machineId, 'readFilePreviewChunk', { token, offset });
}

export async function machineCloseFilePreview(machineId: string, token: string) {
    return apiSocket.machineRPC(machineId, 'closeFilePreview', { token, offset: 0 });
}

// Strict type definitions for all operations

// Permission operation types
interface SessionPermissionRequest {
    id: string;
    approved: boolean;
    reason?: string;
    mode?: 'default' | 'acceptEdits' | 'auto' | 'bypassPermissions' | 'plan' | 'auto_edit';
    allowTools?: string[];
    decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort';
    answers?: Record<string, string>;
    /** Codex: the proposed command prefix to allow from now on */
    execpolicyAmendment?: string[];
}

// Mode change operation types
interface SessionModeChangeRequest {
    to: 'remote' | 'local';
}

// Bash operation types
interface SessionBashRequest {
    command: string;
    cwd?: string;
    timeout?: number;
}

interface SessionBashResponse {
    success: boolean;
    stdout: string;
    stderr: string;
    exitCode: number;
    error?: string;
}

// Read file operation types
interface SessionReadFileRequest {
    path: string;
}

interface SessionReadFileResponse {
    success: boolean;
    content?: string; // base64 encoded
    error?: string;
}

// Write file operation types
interface SessionWriteFileRequest {
    path: string;
    content: string; // base64 encoded
    expectedHash?: string | null;
}

interface SessionWriteFileResponse {
    success: boolean;
    hash?: string;
    error?: string;
}

// List directory operation types
interface SessionListDirectoryRequest {
    path: string;
}

interface DirectoryEntry {
    name: string;
    type: 'file' | 'directory' | 'other';
    size?: number;
    modified?: number;
}

interface SessionListDirectoryResponse {
    success: boolean;
    entries?: DirectoryEntry[];
    error?: string;
}

export type MachineDirectoryEntry = DirectoryEntry;

export type MachineListDirectoryResponse = SessionListDirectoryResponse;

// Directory tree operation types
interface SessionGetDirectoryTreeRequest {
    path: string;
    maxDepth: number;
}

interface TreeNode {
    name: string;
    path: string;
    type: 'file' | 'directory';
    size?: number;
    modified?: number;
    children?: TreeNode[];
}

interface SessionGetDirectoryTreeResponse {
    success: boolean;
    tree?: TreeNode;
    error?: string;
}

// Ripgrep operation types
interface SessionRipgrepRequest {
    args: string[];
    cwd?: string;
}

interface SessionRipgrepResponse {
    success: boolean;
    exitCode?: number;
    stdout?: string;
    stderr?: string;
    error?: string;
}

// Kill session operation types
interface SessionKillRequest {
    // No parameters needed
}

interface SessionKillResponse {
    success: boolean;
    message: string;
}

// Response types for spawn session
export type SpawnSessionResult =
    | { type: 'success'; sessionId: string }
    | { type: 'requestToApproveDirectoryCreation'; directory: string }
    | { type: 'error'; errorMessage: string };

// Extra MCP server payload sent to CLI daemon (supports both HTTP and STDIO across all agents)
export type SpawnMcpServerConfig =
    | {
        name: string;
        type?: 'http';
        url: string;
        headers?: Record<string, string>;
    }
    | {
        name: string;
        type: 'stdio';
        command: string;
        args?: string[];
        env?: Record<string, string>;
    };

// Options for spawning a session
export interface SpawnSessionOptions {
    machineId: string;
    directory: string;
    approvedNewDirectoryCreation?: boolean;
    token?: string;
    agent?: 'claude' | 'codex' | 'gemini' | 'antigravity' | 'deepseek' | 'qoder';
    // Qoder (`intl`) or Qoder CN (`cn`) for a Qoder session; without it the daemon starts the build it finds first
    qoderBuild?: QoderBuild;
    resumeSessionId?: string;
    sessionTitle?: string;
    // The appendSystemPrompt this session's messages will carry (defaults to the plain app prompt), so agents
    // that start their CLI before the first message (Antigravity, Qoder, DeepSeek) start it with that prompt
    appendSystemPrompt?: string;
    // The session this one is a copy of, named at the top of its backfilled history; its context
    // window lets the copy's usage bar read right before the copy has run a turn of its own
    forkedFrom?: { sessionId?: string; title?: string; contextWindowSize?: number };
    skipForkSession?: boolean;
    // Extra environment variables for the agent process (e.g. a GitHub token); the daemon adds them on top of its own environment
    environmentVariables?: Record<string, string>;
    // Worktree metadata - passed to CLI so it's included in initial metadata (avoids race condition)
    worktreeBasePath?: string;
    worktreeBranchName?: string;
    // Extra MCP servers to inject (e.g., DooTask MCP, GitHub MCP, user-configured HTTP/STDIO MCPs)
    mcpServers?: Array<SpawnMcpServerConfig>;
    // Multi-repo workspace
    workspaceRepos?: Array<{
        repoId?: string;
        path: string;
        basePath: string;
        branchName: string;
        targetBranch?: string;
        displayName?: string;
    }>;
    workspacePath?: string;
    repoScripts?: Array<{
        repoDisplayName: string;
        worktreePath: string;
        setupScript?: string;
        parallelSetup?: boolean;
        cleanupScript?: string;
        archiveScript?: string;
        devServerScript?: string;
    }>;
}

export interface ClaudeSessionIndexEntry {
    sessionId: string;
    projectId: string;
    originalPath: string | null;
    title?: string | null;
    updatedAt?: number;
    messageCount?: number;
    gitBranch?: string | null;
}

export interface ClaudeSessionPreviewMessage {
    role: 'user' | 'assistant';
    content: string;
    timestamp?: string;
}

export interface UserMessageWithUuid {
    uuid: string;
    content: string;
    timestamp?: string;
    index: number;
}

export interface UserMessagePage {
    messages: UserMessageWithUuid[];
    hasMore: boolean;
    nextBeforeIndex: number | null;
}

export type ResolvedForkTarget = Pick<UserMessageWithUuid, 'uuid' | 'timestamp' | 'index'>;

/** @deprecated Use UserMessageWithUuid instead */
export type ClaudeUserMessageWithUuid = UserMessageWithUuid;

/** Unified session entry type for multi-agent history browser */
export interface AgentSessionIndexEntry {
    sessionId: string;
    agent: 'claude' | 'codex' | 'gemini' | 'antigravity' | 'deepseek' | 'qoder';
    qoderBuild?: QoderBuild; // Qoder only: which build's directory the conversation is saved in
    originalPath: string | null;
    title?: string | null;
    updatedAt?: number;
    messageCount?: number;
    gitBranch?: string | null;
    projectId?: string; // Claude only
}

/** Agent-agnostic alias for preview messages */
export type SessionPreviewMessage = ClaudeSessionPreviewMessage;

// Exported session operation functions

/**
 * Spawn a new remote session on a specific machine
 */
export async function machineSpawnNewSession(options: SpawnSessionOptions): Promise<SpawnSessionResult> {

    const { machineId, directory, approvedNewDirectoryCreation = false, token, agent, qoderBuild, resumeSessionId, sessionTitle, appendSystemPrompt = buildAppendSystemPrompt(), forkedFrom, skipForkSession, environmentVariables, worktreeBasePath, worktreeBranchName, mcpServers, workspaceRepos, workspacePath, repoScripts } = options;

    try {
        const result = await apiSocket.machineSpawnHTTP<SpawnSessionResult | { error: string }>(
            machineId,
            { type: 'spawn-in-directory', directory, approvedNewDirectoryCreation, token, agent, qoderBuild, resumeSessionId, sessionTitle, appendSystemPrompt, forkedFrom, skipForkSession, environmentVariables, worktreeBasePath, worktreeBranchName, mcpServers, workspaceRepos, workspacePath, repoScripts }
        );
        if ('error' in result) {
            return { type: 'error', errorMessage: result.error };
        }
        return result;
    } catch (error) {
        // Handle RPC errors
        return {
            type: 'error',
            errorMessage: error instanceof Error
                ? error.name === 'AbortError' ? 'Session startup timed out.' : error.message
                : 'Failed to spawn session'
        };
    }
}

/**
 * Discover the slash commands and skills an agent would offer in a directory, before any session
 * runs there (used by the new-session screen for autocomplete)
 */
export async function machineDiscoverCapabilities(
    machineId: string,
    agent: 'claude' | 'codex' | 'gemini' | 'antigravity' | 'deepseek' | 'qoder',
    directory: string,
    qoderBuild?: QoderBuild
): Promise<SessionCapabilities> {
    const result = await apiSocket.machineRPC<unknown, { agent: string; directory: string; qoderBuild?: QoderBuild }>(
        machineId,
        'discover-capabilities',
        { agent, directory, qoderBuild },
        10000
    );
    return SessionCapabilitiesSchema.parse(result);
}

/**
 * Stop the daemon on a specific machine
 */
export async function machineStopDaemon(machineId: string): Promise<{ message: string }> {
    const result = await apiSocket.machineRPC<{ message: string }, {}>(
        machineId,
        'stop-daemon',
        {}
    );
    return result;
}

export type MachineUpdateCliResult = {
    status: 'started' | 'up-to-date' | 'busy' | 'unsupported' | 'check-failed';
    reason?: string;
    latestVersion?: string;
};

/** The target has no handler for the RPC: the session process or daemon is gone, or predates it. */
export function isRpcMethodNotAvailable(message: string | undefined): boolean {
    return /RPC method not available/i.test(message ?? '');
}

export type AgentCliUpdateResult = { status: 'started' | 'up-to-date' | 'busy' | 'unsupported' | 'not-installed' };

/**
 * Update one agent's CLI on a machine, or with no agent every agent CLI with a newer version, one
 * after another. Progress lands in `daemonState.agentClis`; nothing restarts.
 */
export async function machineUpdateAgentCli(machineId: string, agent?: AgentChoice): Promise<AgentCliUpdateResult> {
    // The daemon may look the versions up again before answering
    return await apiSocket.machineRPC<AgentCliUpdateResult, { agent?: AgentChoice }>(machineId, 'agent-cli-update', agent ? { agent } : {}, 60000);
}

/**
 * Install the latest CLI on a machine; its daemon restarts on it by itself
 */
export async function machineUpdateCli(machineId: string): Promise<MachineUpdateCliResult> {
    // The daemon looks up the latest version before answering, which can be slow on poor networks
    return await apiSocket.machineRPC<MachineUpdateCliResult, {}>(machineId, 'update-cli', {}, 60000);
}

export type CliUpdateCheck = {
    latestVersion: string | null;
    checkedAt?: number;
    // The installed agent CLIs, looked up with it; absent on daemons that do not report them
    agentClis?: AgentCliStatus[];
};

/**
 * Have a machine's daemon look up the latest CLI, and the versions of its agent CLIs, unless its last
 * lookup is at most `maxAgeMs` old. The result lands in `daemonState.cliUpdate` and
 * `daemonState.agentClis`. Daemons before 0.13 check by themselves only.
 */
export async function machineCheckCliUpdate(machineId: string, maxAgeMs: number): Promise<CliUpdateCheck | null> {
    try {
        return await apiSocket.machineRPC<CliUpdateCheck, { maxAgeMs: number }>(machineId, 'check-cli-update', { maxAgeMs }, 60000);
    } catch (error) {
        if (error instanceof Error && isRpcMethodNotAvailable(error.message)) return null;
        throw error;
    }
}

export type CliUpdatePreflight = {
    currentVersion: string;
    latestVersion: string | null;
    checkedAt?: number;
    installing: boolean;
    support: { supported: true; packageManager: 'npm' | 'pnpm' | 'yarn'; sudo: boolean } | { supported: false; reason: string };
    // What to run on the machine when the daemon cannot install by itself
    manualCommand: string;
    // What restarting the daemon interrupts; `terminals` leaves out those kept alive by tmux
    activity: { sessions: number; terminals: number; executions: number };
};

/**
 * What installing the latest CLI on a machine involves. Null for daemons before 0.13, which can
 * still install through `machineUpdateCli` but cannot tell what a restart interrupts.
 */
export async function machineCliUpdatePreflight(machineId: string): Promise<CliUpdatePreflight | null> {
    try {
        return await apiSocket.machineRPC<CliUpdatePreflight, {}>(machineId, 'cli-update-preflight', {}, 60000);
    } catch (error) {
        if (error instanceof Error && isRpcMethodNotAvailable(error.message)) return null;
        throw error;
    }
}

export type MachineUsageSyncResult = {
    skipped?: boolean;
    totalFiles: number;
    parsedFiles: number;
    cachedFiles: number;
    uploadedBuckets: number;
    durationMs: number;
};

/**
 * Ask an online machine's daemon to scan local agent logs and push any changed hourly usage buckets.
 * Returns null if the daemon is older and does not expose `usage-sync-now` or times out.
 */
export async function machineSyncUsageNow(machineId: string, timeoutMs = 4000): Promise<MachineUsageSyncResult | null> {
    try {
        return await apiSocket.machineRPC<MachineUsageSyncResult, {}>(machineId, 'usage-sync-now', {}, timeoutMs);
    } catch {
        return null;
    }
}

/**
 * List Claude sessions from local Claude index on a machine
 */
export async function machineListClaudeSessions(
    machineId: string,
    options?: { offset?: number; limit?: number; query?: string; waitForRefresh?: boolean; timeoutMs?: number }
): Promise<{ sessions: ClaudeSessionIndexEntry[]; total: number; fromCache?: boolean }> {
    const timeoutMs = options?.timeoutMs ?? 30000;

    const rpcPromise = apiSocket.machineRPC<any, { offset?: number; limit?: number; query?: string; waitForRefresh?: boolean }>(
        machineId,
        'claude-list-sessions',
        {
            offset: options?.offset,
            limit: options?.limit,
            query: options?.query,
            waitForRefresh: options?.waitForRefresh,
        }
    );

    const timeoutPromise = new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('Request timed out')), timeoutMs);
    });

    const result = await Promise.race([rpcPromise, timeoutPromise]);

    if (!result) {
        throw new Error('RPC returned empty response');
    }
    if (result.error) {
        throw new Error(result.error);
    }
    if (!Array.isArray(result.sessions)) {
        return { sessions: [], total: 0 };
    }
    const total = typeof result.total === 'number' ? result.total : result.sessions.length;
    return { sessions: result.sessions, total, fromCache: result.fromCache };
}

/**
 * Get preview messages from a Claude session
 */
export async function machineGetClaudeSessionPreview(
    machineId: string,
    projectId: string | undefined, // omitted: the machine looks the project up by session id
    sessionId: string,
    options?: { limit?: number; timeoutMs?: number }
): Promise<{ messages: ClaudeSessionPreviewMessage[] }> {
    const timeoutMs = options?.timeoutMs ?? 10000;
    const limit = options?.limit ?? 10;

    const rpcPromise = apiSocket.machineRPC<any, { projectId?: string; sessionId: string; limit: number }>(
        machineId,
        'claude-session-preview',
        { projectId, sessionId, limit }
    );

    const timeoutPromise = new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('Request timed out')), timeoutMs);
    });

    const result = await Promise.race([rpcPromise, timeoutPromise]);

    if (!result) {
        throw new Error('RPC returned empty response');
    }
    if (result.error) {
        throw new Error(result.error);
    }
    if (!Array.isArray(result.messages)) {
        return { messages: [] };
    }
    return { messages: result.messages };
}

/**
 * List Gemini sessions from a machine
 */
export async function machineListGeminiSessions(
    machineId: string,
    options?: { offset?: number; limit?: number; query?: string; waitForRefresh?: boolean; timeoutMs?: number }
): Promise<{ sessions: AgentSessionIndexEntry[]; total: number; fromCache?: boolean }> {
    const timeoutMs = options?.timeoutMs ?? 30000;

    const rpcPromise = apiSocket.machineRPC<any, { offset?: number; limit?: number; query?: string; waitForRefresh?: boolean }>(
        machineId,
        'gemini-list-sessions',
        {
            offset: options?.offset,
            limit: options?.limit,
            query: options?.query,
            waitForRefresh: options?.waitForRefresh,
        }
    );

    const timeoutPromise = new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('Request timed out')), timeoutMs);
    });

    const result = await Promise.race([rpcPromise, timeoutPromise]);

    if (!result) throw new Error('RPC returned empty response');
    if (result.error) throw new Error(result.error);
    if (!Array.isArray(result.sessions)) return { sessions: [], total: 0 };

    const sessions: AgentSessionIndexEntry[] = result.sessions.map((s: any) => ({
        ...s,
        agent: 'gemini' as const,
    }));
    const total = typeof result.total === 'number' ? result.total : sessions.length;
    return { sessions, total, fromCache: result.fromCache };
}

/**
 * Get preview messages from a Gemini session
 */
export async function machineGetGeminiSessionPreview(
    machineId: string,
    sessionId: string,
    options?: { limit?: number; timeoutMs?: number }
): Promise<{ messages: SessionPreviewMessage[] }> {
    const timeoutMs = options?.timeoutMs ?? 10000;
    const limit = options?.limit ?? 10;

    const rpcPromise = apiSocket.machineRPC<any, { sessionId: string; limit: number }>(
        machineId,
        'gemini-session-preview',
        { sessionId, limit }
    );

    const timeoutPromise = new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('Request timed out')), timeoutMs);
    });

    const result = await Promise.race([rpcPromise, timeoutPromise]);

    if (!result) throw new Error('RPC returned empty response');
    if (result.error) throw new Error(result.error);
    return { messages: Array.isArray(result.messages) ? result.messages : [] };
}

/**
 * List Codex sessions from a machine
 */
export async function machineListCodexSessions(
    machineId: string,
    options?: { offset?: number; limit?: number; query?: string; waitForRefresh?: boolean; timeoutMs?: number }
): Promise<{ sessions: AgentSessionIndexEntry[]; total: number; fromCache?: boolean }> {
    const timeoutMs = options?.timeoutMs ?? 30000;

    const rpcPromise = apiSocket.machineRPC<any, { offset?: number; limit?: number; query?: string; waitForRefresh?: boolean }>(
        machineId,
        'codex-list-sessions',
        {
            offset: options?.offset,
            limit: options?.limit,
            query: options?.query,
            waitForRefresh: options?.waitForRefresh,
        }
    );

    const timeoutPromise = new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('Request timed out')), timeoutMs);
    });

    const result = await Promise.race([rpcPromise, timeoutPromise]);

    if (!result) throw new Error('RPC returned empty response');
    if (result.error) throw new Error(result.error);
    if (!Array.isArray(result.sessions)) return { sessions: [], total: 0 };

    const sessions: AgentSessionIndexEntry[] = result.sessions.map((s: any) => ({
        ...s,
        agent: 'codex' as const,
    }));
    const total = typeof result.total === 'number' ? result.total : sessions.length;
    return { sessions, total, fromCache: result.fromCache };
}

/**
 * Get preview messages from a Codex session
 */
export async function machineGetCodexSessionPreview(
    machineId: string,
    codexSessionId: string,
    options?: { limit?: number; timeoutMs?: number }
): Promise<{ messages: SessionPreviewMessage[] }> {
    const timeoutMs = options?.timeoutMs ?? 10000;
    const limit = options?.limit ?? 10;

    const rpcPromise = apiSocket.machineRPC<any, { codexSessionId: string; limit: number }>(
        machineId,
        'codex-session-preview',
        { codexSessionId, limit }
    );

    const timeoutPromise = new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('Request timed out')), timeoutMs);
    });

    const result = await Promise.race([rpcPromise, timeoutPromise]);

    if (!result) throw new Error('RPC returned empty response');
    if (result.error) throw new Error(result.error);
    return { messages: Array.isArray(result.messages) ? result.messages : [] };
}

/**
 * Execute a bash command on a specific machine
 */
export async function machineBash(
    machineId: string,
    command: string,
    cwd: string,
    timeout?: number
): Promise<{
    success: boolean;
    stdout: string;
    stderr: string;
    exitCode: number;
    error?: string;
}> {
    try {
        const rpcTimeout = (timeout || 30000) + 5000;
        const payload = timeout !== undefined ? { command, cwd, timeout } : { command, cwd };
        const result = await apiSocket.machineRPC<{
            success: boolean;
            stdout: string;
            stderr: string;
            exitCode: number;
            error?: string;
        }, {
            command: string;
            cwd: string;
            timeout?: number;
        }>(
            machineId,
            'bash',
            payload,
            rpcTimeout
        );
        return result;
    } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        return {
            success: false,
            stdout: '',
            stderr: message,
            exitCode: -1,
            error: message
        };
    }
}

/**
 * List directory contents on a machine. Machine-scoped common handlers validate
 * paths relative to the daemon user's home directory.
 */
export async function machineListDirectory(
    machineId: string,
    path: string
): Promise<MachineListDirectoryResponse> {
    try {
        const result = await apiSocket.machineRPC<MachineListDirectoryResponse, SessionListDirectoryRequest>(
            machineId,
            'listDirectory',
            { path }
        );
        return result;
    } catch (error) {
        return {
            success: false,
            error: error instanceof Error ? error.message : 'Failed to list directory'
        };
    }
}

/**
 * Update machine metadata with optimistic concurrency control and automatic retry
 */
export async function machineUpdateMetadata(
    machineId: string,
    metadata: MachineMetadata,
    expectedVersion: number,
    maxRetries: number = 3
): Promise<{ version: number; metadata: string }> {
    let currentVersion = expectedVersion;
    let currentMetadata = { ...metadata };
    let retryCount = 0;

    const machineEncryption = sync.encryption.getMachineEncryption(machineId);
    if (!machineEncryption) {
        throw new Error(`Machine encryption not found for ${machineId}`);
    }

    while (retryCount < maxRetries) {
        const encryptedMetadata = await machineEncryption.encryptRaw(currentMetadata);

        const result = await apiSocket.emitWithAck<{
            result: 'success' | 'version-mismatch' | 'error';
            version?: number;
            metadata?: string;
            message?: string;
        }>('machine-update-metadata', {
            machineId,
            metadata: encryptedMetadata,
            expectedVersion: currentVersion
        });

        if (result.result === 'success') {
            return {
                version: result.version!,
                metadata: result.metadata!
            };
        } else if (result.result === 'version-mismatch') {
            // Get the latest version and metadata from the response
            currentVersion = result.version!;
            const latestMetadata = await machineEncryption.decryptRaw(result.metadata!) as MachineMetadata;

            // Merge our changes with the latest metadata
            // Preserve the displayName we're trying to set, but use latest values for other fields
            currentMetadata = {
                ...latestMetadata,
                displayName: metadata.displayName // Keep our intended displayName change
            };

            retryCount++;

            // If we've exhausted retries, throw error
            if (retryCount >= maxRetries) {
                throw new Error(`Failed to update after ${maxRetries} retries due to version conflicts`);
            }

            // Otherwise, loop will retry with updated version and merged metadata
        } else {
            throw new Error(result.message || 'Failed to update machine metadata');
        }
    }

    throw new Error('Unexpected error in machineUpdateMetadata');
}

/**
 * Update session summary (title) by updating session metadata
 */
export async function sessionUpdateSummary(
    sessionId: string,
    currentMetadata: Metadata,
    newSummaryText: string,
    expectedVersion: number,
    pinned?: boolean,
    maxRetries: number = 3
): Promise<{ version: number }> {
    let currentVersion = expectedVersion;

    const sessionEncryption = sync.encryption.getSessionEncryption(sessionId);
    if (!sessionEncryption) {
        throw new Error(`Session encryption not found for ${sessionId}`);
    }

    let metadataToSend: Metadata = {
        ...currentMetadata,
        summary: {
            text: newSummaryText,
            updatedAt: Date.now()
        },
        summaryPinned: pinned
    };

    for (let retryCount = 0; retryCount < maxRetries; retryCount++) {
        const encryptedMetadata = await sessionEncryption.encryptRaw(metadataToSend);

        const result = await apiSocket.emitWithAck<{
            result: 'success' | 'version-mismatch' | 'error';
            version?: number;
            metadata?: string;
            message?: string;
        }>('update-metadata', {
            sid: sessionId,
            metadata: encryptedMetadata,
            expectedVersion: currentVersion
        });

        if (result.result === 'success') {
            return { version: result.version! };
        } else if (result.result === 'version-mismatch') {
            currentVersion = result.version!;
            // Decrypt latest metadata and re-apply our summary change
            const latestMetadata = await sessionEncryption.decryptRaw(result.metadata!) as Metadata;
            metadataToSend = {
                ...latestMetadata,
                summary: {
                    text: newSummaryText,
                    updatedAt: Date.now()
                },
                summaryPinned: pinned
            };
        } else {
            throw new Error(result.message || 'Failed to update session metadata');
        }
    }

    throw new Error(`Failed to update after ${maxRetries} retries due to version conflicts`);
}

/**
 * Update arbitrary metadata fields on a session (with encryption and version-conflict retry)
 */
export async function sessionUpdateMetadataFields(
    sessionId: string,
    currentMetadata: Metadata,
    updates: Partial<Metadata>,
    expectedVersion: number,
    maxRetries: number = 3
): Promise<{ version: number; metadata: Metadata }> {
    let currentVersion = expectedVersion;

    const sessionEncryption = sync.encryption.getSessionEncryption(sessionId);
    if (!sessionEncryption) {
        throw new Error(`Session encryption not found for ${sessionId}`);
    }

    let metadataToSend: Metadata = { ...currentMetadata, ...updates };

    for (let retryCount = 0; retryCount < maxRetries; retryCount++) {
        const encryptedMetadata = await sessionEncryption.encryptRaw(metadataToSend);

        const result = await apiSocket.emitWithAck<{
            result: 'success' | 'version-mismatch' | 'error';
            version?: number;
            metadata?: string;
            message?: string;
        }>('update-metadata', {
            sid: sessionId,
            metadata: encryptedMetadata,
            expectedVersion: currentVersion
        });

        if (result.result === 'success') {
            return { version: result.version!, metadata: metadataToSend };
        } else if (result.result === 'version-mismatch') {
            currentVersion = result.version!;
            const latestMetadata = await sessionEncryption.decryptRaw(result.metadata!) as Metadata;
            metadataToSend = { ...latestMetadata, ...updates };
        } else {
            throw new Error(result.message || 'Failed to update session metadata');
        }
    }

    throw new Error(`Failed to update after ${maxRetries} retries due to version conflicts`);
}

/**
 * Toggle whether a first-class subsession automatically reports turn completions back to its parent session.
 * Merges into the latest `metadata.subsession` on version-mismatch retries so concurrent CLI status updates
 * are preserved, and updates the local store immediately on success.
 */
export async function sessionSetSubsessionAutoCallback(
    sessionId: string,
    autoCallback: boolean,
    maxRetries: number = 3
): Promise<{ version: number; metadata: Metadata }> {
    const session = storage.getState().sessions[sessionId];
    if (!session?.metadata) {
        throw new Error(`Session metadata unavailable for ${sessionId}`);
    }
    const parentSessionId = session.parentSessionId ?? session.metadata.subsession?.parentSessionId;
    if (!parentSessionId) {
        throw new Error(`Session ${sessionId} is not a subsession`);
    }

    const sessionEncryption = sync.encryption.getSessionEncryption(sessionId);
    if (!sessionEncryption) {
        throw new Error(`Session encryption not found for ${sessionId}`);
    }

    const fallbackDepth = typeof session.subsessionDepth === 'number' && session.subsessionDepth >= 1
        ? session.subsessionDepth
        : 1;
    const applyChange = (base: Metadata): Metadata => ({
        ...base,
        subsession: {
            ...(base.subsession ?? { parentSessionId, depth: fallbackDepth }),
            autoCallback,
        },
    });

    let currentVersion = session.metadataVersion;
    let metadataToSend = applyChange(session.metadata);

    for (let retryCount = 0; retryCount < maxRetries; retryCount++) {
        const encryptedMetadata = await sessionEncryption.encryptRaw(metadataToSend);
        const result = await apiSocket.emitWithAck<{
            result: 'success' | 'version-mismatch' | 'error';
            version?: number;
            metadata?: string;
            message?: string;
        }>('update-metadata', {
            sid: sessionId,
            metadata: encryptedMetadata,
            expectedVersion: currentVersion,
        });

        if (result.result === 'success') {
            const version = result.version!;
            const latest = storage.getState().sessions[sessionId];
            if (latest) {
                storage.getState().applySessions([{ ...latest, metadata: metadataToSend, metadataVersion: version }]);
            }
            return { version, metadata: metadataToSend };
        } else if (result.result === 'version-mismatch') {
            currentVersion = result.version!;
            const latestMetadata = await sessionEncryption.decryptRaw(result.metadata!) as Metadata;
            metadataToSend = applyChange(latestMetadata);
        } else {
            throw new Error(result.message || 'Failed to update subsession auto-callback');
        }
    }

    throw new Error(`Failed to update after ${maxRetries} retries due to version conflicts`);
}

/**
 * Toggle push & desktop notification Do Not Disturb for a session.
 * Merges into the latest metadata on version-mismatch retries and updates local storage immediately on success.
 */
export async function sessionSetNotificationsMuted(
    sessionId: string,
    notificationsMuted: boolean,
    maxRetries: number = 3
): Promise<{ version: number; metadata: Metadata }> {
    const session = storage.getState().sessions[sessionId];
    if (!session?.metadata) {
        throw new Error(`Session metadata unavailable for ${sessionId}`);
    }

    const sessionEncryption = sync.encryption.getSessionEncryption(sessionId);
    if (!sessionEncryption) {
        throw new Error(`Session encryption not found for ${sessionId}`);
    }

    const applyChange = (base: Metadata): Metadata => ({
        ...base,
        notificationsMuted,
    });

    let currentVersion = session.metadataVersion;
    let metadataToSend = applyChange(session.metadata);

    for (let retryCount = 0; retryCount < maxRetries; retryCount++) {
        const encryptedMetadata = await sessionEncryption.encryptRaw(metadataToSend);
        const result = await apiSocket.emitWithAck<{
            result: 'success' | 'version-mismatch' | 'error';
            version?: number;
            metadata?: string;
            message?: string;
        }>('update-metadata', {
            sid: sessionId,
            metadata: encryptedMetadata,
            expectedVersion: currentVersion,
        });

        if (result.result === 'success') {
            const version = result.version!;
            const latest = storage.getState().sessions[sessionId];
            if (latest) {
                storage.getState().applySessions([{ ...latest, metadata: metadataToSend, metadataVersion: version }]);
            }
            return { version, metadata: metadataToSend };
        } else if (result.result === 'version-mismatch') {
            currentVersion = result.version!;
            const latestMetadata = await sessionEncryption.decryptRaw(result.metadata!) as Metadata;
            metadataToSend = applyChange(latestMetadata);
        } else {
            throw new Error(result.message || 'Failed to update session mute setting');
        }
    }

    throw new Error(`Failed to update after ${maxRetries} retries due to version conflicts`);
}

/**
 * Abort the current session operation
 */
export async function sessionAbort(sessionId: string): Promise<void> {
    await apiSocket.sessionRPC(sessionId, 'abort', {
        reason: `The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.`
    });
}

/**
 * Allow a permission request
 */
export async function sessionAllow(sessionId: string, id: string, mode?: 'default' | 'acceptEdits' | 'auto' | 'bypassPermissions' | 'plan' | 'auto_edit', allowedTools?: string[], decision?: 'approved' | 'approved_for_session', answers?: Record<string, string>, execpolicyAmendment?: string[]): Promise<void> {
    const request: SessionPermissionRequest = { id, approved: true, mode, allowTools: allowedTools, decision, answers, execpolicyAmendment };
    await apiSocket.sessionRPC(sessionId, 'permission', request);
}

/**
 * Deny a permission request
 */
export async function sessionDeny(sessionId: string, id: string, mode?: 'default' | 'acceptEdits' | 'auto' | 'bypassPermissions' | 'plan', allowedTools?: string[], decision?: 'denied' | 'abort'): Promise<void> {
    const request: SessionPermissionRequest = { id, approved: false, mode, allowTools: allowedTools, decision };
    await apiSocket.sessionRPC(sessionId, 'permission', request);
}

/**
 * Request mode change for a session
 */
export async function sessionSwitch(sessionId: string, to: 'remote' | 'local'): Promise<boolean> {
    const request: SessionModeChangeRequest = { to };
    const response = await apiSocket.sessionRPC<boolean, SessionModeChangeRequest>(
        sessionId,
        'switch',
        request,
    );
    return response;
}

/**
 * Execute a bash command in the session (prefers the machine daemon for owner sessions so
 * hibernated/offline/archived sessions run without waking a session CLI process).
 */
export async function sessionBash(sessionId: string, request: SessionBashRequest): Promise<SessionBashResponse> {
    try {
        // RPC timeout = command timeout + 5s buffer for network round-trip
        const rpcTimeout = (request.timeout || 30000) + 5000;
        const ctx = await resolveSessionDaemonContext(sessionId);
        const resolvedCwd = resolveSessionPathForDaemon(request.cwd, ctx.sessionPath);
        if (ctx.machineId && resolvedCwd) {
            try {
                const response = await apiSocket.machineRPC<SessionBashResponse, SessionBashRequest>(
                    ctx.machineId,
                    'bash',
                    { ...request, cwd: resolvedCwd },
                    rpcTimeout
                );
                if (typeof response?.success === 'boolean') {
                    return response;
                }
            } catch (error) {
                if (!shouldFallbackFromDaemonRpc(error, ctx.session)) {
                    throw error;
                }
            }
        }
        if (!canFallbackToSessionRpc(ctx)) {
            return {
                success: false,
                stdout: '',
                stderr: 'Machine daemon is offline',
                exitCode: -1,
                error: 'Machine daemon is offline'
            };
        }
        const response = await apiSocket.sessionRPC<SessionBashResponse, SessionBashRequest>(
            sessionId,
            'bash',
            request,
            rpcTimeout
        );
        return response;
    } catch (error) {
        return {
            success: false,
            stdout: '',
            stderr: error instanceof Error ? error.message : 'Unknown error',
            exitCode: -1,
            error: error instanceof Error ? error.message : 'Unknown error'
        };
    }
}

/**
 * Read a file from the session (prefers the machine daemon for owner sessions).
 */
export async function sessionReadFile(sessionId: string, path: string): Promise<SessionReadFileResponse> {
    try {
        const ctx = await resolveSessionDaemonContext(sessionId);
        const resolvedPath = resolveSessionPathForDaemon(path, ctx.sessionPath);
        if (ctx.machineId && resolvedPath) {
            try {
                const response = await apiSocket.machineRPC<SessionReadFileResponse, SessionReadFileRequest>(
                    ctx.machineId,
                    'readFile',
                    { path: resolvedPath }
                );
                if (typeof response?.success === 'boolean') {
                    return response;
                }
            } catch (error) {
                if (!shouldFallbackFromDaemonRpc(error, ctx.session)) {
                    throw error;
                }
            }
        }
        if (!canFallbackToSessionRpc(ctx)) {
            return { success: false, error: 'Machine daemon is offline' };
        }
        const request: SessionReadFileRequest = { path };
        const response = await apiSocket.sessionRPC<SessionReadFileResponse, SessionReadFileRequest>(
            sessionId,
            'readFile',
            request
        );
        return response;
    } catch (error) {
        return {
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error'
        };
    }
}

/**
 * Read a file directly from a machine daemon (owner-only, root-scoped).
 */
export async function machineReadFile(machineId: string, path: string): Promise<SessionReadFileResponse> {
    try {
        const request: SessionReadFileRequest = { path };
        const response = await apiSocket.machineRPC<SessionReadFileResponse, SessionReadFileRequest>(
            machineId,
            'readFile',
            request
        );
        return response;
    } catch (error) {
        return {
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error'
        };
    }
}

/**
 * Write a file to the session (prefers the machine daemon for owner sessions).
 */
export async function sessionWriteFile(
    sessionId: string,
    path: string,
    content: string,
    expectedHash?: string | null
): Promise<SessionWriteFileResponse> {
    try {
        const ctx = await resolveSessionDaemonContext(sessionId);
        const resolvedPath = resolveSessionPathForDaemon(path, ctx.sessionPath);
        if (ctx.machineId && resolvedPath) {
            try {
                const response = await apiSocket.machineRPC<SessionWriteFileResponse, SessionWriteFileRequest>(
                    ctx.machineId,
                    'writeFile',
                    { path: resolvedPath, content, expectedHash }
                );
                if (typeof response?.success === 'boolean') {
                    return response;
                }
            } catch (error) {
                if (!shouldFallbackFromDaemonRpc(error, ctx.session)) {
                    throw error;
                }
            }
        }
        if (!canFallbackToSessionRpc(ctx)) {
            return { success: false, error: 'Machine daemon is offline' };
        }
        const request: SessionWriteFileRequest = { path, content, expectedHash };
        const response = await apiSocket.sessionRPC<SessionWriteFileResponse, SessionWriteFileRequest>(
            sessionId,
            'writeFile',
            request
        );
        return response;
    } catch (error) {
        return {
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error'
        };
    }
}

/**
 * List directory contents in the session (prefers the machine daemon for owner sessions).
 */
export async function sessionListDirectory(sessionId: string, path: string): Promise<SessionListDirectoryResponse> {
    try {
        const ctx = await resolveSessionDaemonContext(sessionId);
        const resolvedPath = resolveSessionPathForDaemon(path, ctx.sessionPath);
        if (ctx.machineId && resolvedPath) {
            try {
                const response = await apiSocket.machineRPC<SessionListDirectoryResponse, SessionListDirectoryRequest>(
                    ctx.machineId,
                    'listDirectory',
                    { path: resolvedPath }
                );
                if (typeof response?.success === 'boolean') {
                    return response;
                }
            } catch (error) {
                if (!shouldFallbackFromDaemonRpc(error, ctx.session)) {
                    throw error;
                }
            }
        }
        if (!canFallbackToSessionRpc(ctx)) {
            return { success: false, error: 'Machine daemon is offline' };
        }
        const request: SessionListDirectoryRequest = { path };
        const response = await apiSocket.sessionRPC<SessionListDirectoryResponse, SessionListDirectoryRequest>(
            sessionId,
            'listDirectory',
            request
        );
        return response;
    } catch (error) {
        return {
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error'
        };
    }
}

/**
 * Get directory tree from the session (prefers the machine daemon for owner sessions).
 */
export async function sessionGetDirectoryTree(
    sessionId: string,
    path: string,
    maxDepth: number
): Promise<SessionGetDirectoryTreeResponse> {
    try {
        const ctx = await resolveSessionDaemonContext(sessionId);
        const resolvedPath = resolveSessionPathForDaemon(path, ctx.sessionPath);
        if (ctx.machineId && resolvedPath) {
            try {
                const response = await apiSocket.machineRPC<SessionGetDirectoryTreeResponse, SessionGetDirectoryTreeRequest>(
                    ctx.machineId,
                    'getDirectoryTree',
                    { path: resolvedPath, maxDepth }
                );
                if (typeof response?.success === 'boolean') {
                    return response;
                }
            } catch (error) {
                if (!shouldFallbackFromDaemonRpc(error, ctx.session)) {
                    throw error;
                }
            }
        }
        if (!canFallbackToSessionRpc(ctx)) {
            return { success: false, error: 'Machine daemon is offline' };
        }
        const request: SessionGetDirectoryTreeRequest = { path, maxDepth };
        const response = await apiSocket.sessionRPC<SessionGetDirectoryTreeResponse, SessionGetDirectoryTreeRequest>(
            sessionId,
            'getDirectoryTree',
            request
        );
        return response;
    } catch (error) {
        return {
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error'
        };
    }
}

/**
 * Run ripgrep in the session (prefers the machine daemon for owner sessions).
 */
export async function sessionRipgrep(
    sessionId: string,
    args: string[],
    cwd?: string
): Promise<SessionRipgrepResponse> {
    try {
        const ctx = await resolveSessionDaemonContext(sessionId);
        const resolvedCwd = resolveSessionPathForDaemon(cwd, ctx.sessionPath);
        if (ctx.machineId && resolvedCwd) {
            try {
                const response = await apiSocket.machineRPC<SessionRipgrepResponse, SessionRipgrepRequest>(
                    ctx.machineId,
                    'ripgrep',
                    { args, cwd: resolvedCwd }
                );
                if (typeof response?.success === 'boolean') {
                    return response;
                }
            } catch (error) {
                if (!shouldFallbackFromDaemonRpc(error, ctx.session)) {
                    throw error;
                }
            }
        }
        if (!canFallbackToSessionRpc(ctx)) {
            return { success: false, error: 'Machine daemon is offline' };
        }
        const request: SessionRipgrepRequest = { args, cwd };
        const response = await apiSocket.sessionRPC<SessionRipgrepResponse, SessionRipgrepRequest>(
            sessionId,
            'ripgrep',
            request
        );
        return response;
    } catch (error) {
        return {
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error'
        };
    }
}

export interface SessionDiffDetailResponse {
    success: boolean;
    diff?: string;
    additions?: number;
    deletions?: number;
    error?: string;
}

export interface SessionToolOutputResponse {
    success: boolean;
    toolName?: string;
    agent?: string;
    result?: unknown;
    error?: string;
}

/**
 * Fetch a persisted diff record, asking the machine daemon first so hibernated/offline/archived
 * sessions load without waking a session process; falls back to sessionRPC for shared sessions or older daemons.
 */
export async function sessionGetDiffDetail(
    sessionId: string,
    request: { callId: string; filePath: string },
): Promise<SessionDiffDetailResponse> {
    const machineId = storage.getState().sessions[sessionId]?.metadata?.machineId;
    if (machineId) {
        const response = await apiSocket.machineRPC<
            SessionDiffDetailResponse,
            { sessionId: string; callId: string; filePath: string }
        >(machineId, 'getDiffDetail', { sessionId, ...request }).catch(() => null);
        if (typeof response?.success === 'boolean') {
            return response;
        }
    }
    return apiSocket.sessionRPC<SessionDiffDetailResponse, { callId: string; filePath: string }>(
        sessionId,
        'getDiffDetail',
        request,
    );
}

/**
 * Fetch a persisted tool output record, asking the machine daemon first so hibernated/offline/archived
 * sessions load without waking a session process; falls back to sessionRPC for shared sessions or older daemons.
 */
export async function sessionGetToolOutput(
    sessionId: string,
    request: { callId: string },
): Promise<SessionToolOutputResponse> {
    const machineId = storage.getState().sessions[sessionId]?.metadata?.machineId;
    if (machineId) {
        const response = await apiSocket.machineRPC<
            SessionToolOutputResponse,
            { sessionId: string; callId: string }
        >(machineId, 'getToolOutput', { sessionId, ...request }).catch(() => null);
        if (typeof response?.success === 'boolean') {
            return response;
        }
    }
    return apiSocket.sessionRPC<SessionToolOutputResponse, { callId: string }>(
        sessionId,
        'getToolOutput',
        request,
    );
}

/**
 * Kill the session process immediately
 */
export async function sessionKill(sessionId: string): Promise<SessionKillResponse> {
    try {
        const response = await apiSocket.sessionRPC<SessionKillResponse, {}>(
            sessionId,
            'killSession',
            {}
        );
        return response;
    } catch (error) {
        return {
            success: false,
            message: error instanceof Error ? error.message : 'Unknown error'
        };
    }
}

export interface SessionHibernateResponse {
    ok: boolean;
    reason?: string;
    unsupported?: boolean;
}

export type SessionRestartInPlaceResponse = SessionHibernateResponse;

async function invokeSessionHibernateRpc(
    sessionId: string,
    method: 'hibernateNow' | 'restartInPlace',
): Promise<SessionHibernateResponse> {
    try {
        const response = await apiSocket.sessionRPC<{ ok?: boolean; reason?: string }, Record<string, never>>(
            sessionId,
            method,
            {}
        );
        if (response?.ok) {
            return { ok: true };
        }
        return {
            ok: false,
            reason: response?.reason || 'rejected',
            unsupported: response?.reason === 'not_eligible',
        };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const unsupported = /not available|not found|unknown method|not implemented/i.test(message);
        return {
            ok: false,
            reason: unsupported ? 'unsupported' : message,
            unsupported,
        };
    }
}

/**
 * Ask a running daemon-spawned CLI process to snapshot its state, transition to
 * hibernated on the server (without ending the session), and exit cleanly so the
 * daemon can immediately wake the same sessionId with the latest CLI binary.
 */
export function sessionRestartInPlace(sessionId: string): Promise<SessionRestartInPlaceResponse> {
    return invokeSessionHibernateRpc(sessionId, 'restartInPlace');
}

/**
 * Manually hibernate a running daemon-spawned CLI session immediately so it
 * releases memory down to 0 MB while staying online and waking transparently
 * on the next message.
 *
 * Uses the dedicated `hibernateNow` RPC and falls back to `restartInPlace`
 * (without waking) for older CLIs that predate `hibernateNow`.
 */
export async function sessionHibernate(sessionId: string): Promise<SessionHibernateResponse> {
    const result = await invokeSessionHibernateRpc(sessionId, 'hibernateNow');
    if (!result.ok && result.unsupported && result.reason === 'unsupported') {
        return invokeSessionHibernateRpc(sessionId, 'restartInPlace');
    }
    return result;
}

export interface SessionWakeResponse {
    ok: boolean;
    alreadyOnline?: boolean;
    reason?: string;
    error?: string;
}

export interface SessionResumeTarget {
    id: string;
    tag: string;
    active: boolean;
    hibernated: boolean;
    isSubsession: boolean;
    subsessionStatus: string | null;
}

/**
 * Fetch owner-only resume metadata (`tag`, hibernation/subsession status) for seamless in-place session revival.
 */
export async function sessionGetResumeTarget(
    sessionId: string,
): Promise<{ ok: true; target: SessionResumeTarget } | { ok: false; unsupported?: boolean; error?: string }> {
    try {
        const response = await apiSocket.request(`/v1/sessions/${sessionId}/resume-target`, {
            method: 'GET',
        });
        if (response.status === 404) {
            return { ok: false, unsupported: true, error: 'Resume target endpoint not available' };
        }
        if (!response.ok) {
            const text = await response.text().catch(() => '');
            return { ok: false, error: text || `HTTP ${response.status}` };
        }
        const target = await response.json() as SessionResumeTarget;
        return { ok: true, target };
    } catch (error) {
        return {
            ok: false,
            error: error instanceof Error ? error.message : 'Unknown error',
        };
    }
}

export interface MachineResumeSessionInPlaceParams {
    sessionId: string;
    sessionTag: string;
    encryptionKeyBase64?: string;
    directory: string;
    agent: 'claude' | 'codex' | 'gemini' | 'antigravity' | 'deepseek' | 'qoder';
    nativeSessionId: string;
    qoderBuild?: 'cn' | 'intl';
    permissionMode?: string;
    appendSystemPrompt?: string;
    mcpServers?: unknown[];
}

export type MachineResumeSessionInPlaceResult =
    | { type: 'success'; sessionId: string }
    | { type: 'error'; reason?: string; errorMessage: string; unsupported?: boolean };

/**
 * Ask a machine daemon (over E2E-encrypted machineRPC) to revive a disconnected or archived
 * session in place under its original sessionId & encryption key.
 */
export async function machineResumeSessionInPlace(
    machineId: string,
    params: MachineResumeSessionInPlaceParams,
): Promise<MachineResumeSessionInPlaceResult> {
    try {
        const result = await apiSocket.machineRPC<MachineResumeSessionInPlaceResult, MachineResumeSessionInPlaceParams>(
            machineId,
            'resume-session-in-place',
            params,
            120_000,
        );
        return result;
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const unsupported = /not available|not found|unknown method|not implemented/i.test(message);
        return {
            type: 'error',
            reason: unsupported ? 'unsupported' : 'rpc_error',
            errorMessage: message,
            unsupported,
        };
    }
}

/**
 * Ask the server to wake a hibernated session in place via its machine daemon.
 */
export async function sessionWake(
    sessionId: string,
    opts?: { waitForDisconnectMs?: number },
): Promise<SessionWakeResponse> {
    try {
        const response = await apiSocket.request(`/v1/sessions/${sessionId}/wake`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(opts ?? {}),
        });
        if (!response.ok) {
            const text = await response.text().catch(() => '');
            return {
                ok: false,
                reason: `http_${response.status}`,
                error: text || `HTTP ${response.status}`,
            };
        }
        const data = await response.json() as SessionWakeResponse;
        return data;
    } catch (error) {
        return {
            ok: false,
            reason: 'network_error',
            error: error instanceof Error ? error.message : 'Unknown error',
        };
    }
}

/**
 * Mark a stopped session archived. The CLI writes this too as it exits, but without waiting for the
 * server, so a version conflict on the way out loses it — and with it the archived, read-only screen.
 */
async function persistArchivedLifecycle(sessionId: string): Promise<void> {
    const session = storage.getState().sessions[sessionId];
    if (!session?.metadata) throw new Error('session-metadata-unavailable');
    const written = await sessionUpdateMetadataFields(sessionId, session.metadata, { lifecycleState: 'archived', lifecycleStateSince: Date.now() }, session.metadataVersion);
    // Apply it now rather than on the server's echo, so the session never lingers as disconnected.
    const latest = storage.getState().sessions[sessionId];
    if (latest) storage.getState().applySessions([{ ...latest, metadata: written.metadata, metadataVersion: written.version }]);
}

async function endSessionOnServer(sessionId: string): Promise<void> {
    try {
        await apiSocket.request(`/v1/sessions/${encodeURIComponent(sessionId)}/end`, {
            method: 'POST',
        });
    } catch {
        // Best-effort: older servers may not expose /end yet, and persistArchivedLifecycle still records archive.
    }
}

/**
 * Keep Happy's stop-based archive behavior, then synchronize Codex's native history.
 * Archiving records the user's decision, which does not depend on reaching the process: the
 * archived mark is written either way, and stopping the process is the part done if it can be.
 */
export async function sessionArchive(
    sessionId: string,
    options?: { wasActive?: boolean; wasHibernated?: boolean },
): Promise<{ success: boolean; message?: string; nativeArchiveError?: string; archiveMetadataError?: string }> {
    const session = storage.getState().sessions[sessionId];
    const metadata = session?.metadata;
    const wasHibernated = Boolean(options?.wasHibernated ?? session?.hibernated);
    const wasActive = Boolean(options?.wasActive ?? session?.active);
    const stopped = wasHibernated
        ? { success: false, message: 'RPC method not available' }
        : await sessionKill(sessionId);
    // No process answers for the session: it is gone (killed, hibernated, or its machine dropped), or
    // cut off from the server, which can still list it as live for up to 10 minutes after. Either way
    // there is nothing to stop from here, so archiving it clears server active/hibernated state and
    // records the lifecycle mark; a process that was only cut off stops itself once it reconnects and
    // sees the mark (the CLI's onArchived).
    const processGone = !stopped.success && isRpcMethodNotAvailable(stopped.message);
    // With no stop to fall back on, a lost write is the archive failing.
    const archiveWithoutProcess = async (nativeArchiveError?: string) => {
        if (wasHibernated || wasActive) {
            await endSessionOnServer(sessionId);
        }
        try {
            await persistArchivedLifecycle(sessionId);
        } catch (error) {
            return { success: false, message: error instanceof Error ? error.message : 'archive-metadata-update-failed' };
        }
        return nativeArchiveError ? { success: true, nativeArchiveError } : { success: true };
    };
    if (metadata?.flavor !== 'codex') {
        if (processGone) return archiveWithoutProcess();
        if (!stopped.success) return stopped;
        // The stop already succeeded, but a lost write leaves the session listed as disconnected:
        // report it so the archive is retried, without restoring the stopped session as live.
        try {
            await persistArchivedLifecycle(sessionId);
        } catch (error) {
            return { success: true, archiveMetadataError: error instanceof Error ? error.message : 'unknown-error' };
        }
        return stopped;
    }
    if (!stopped.success && !processGone) return stopped;

    // Native failures must not roll back Happy's stop or be mistaken for a missing session RPC.
    try {
        if (!metadata.machineId) throw new Error('machine-id-unavailable');
        const result = await apiSocket.machineRPC<{ success: boolean; stopped?: boolean; error?: string }, { sessionId: string; nativeSessionId?: string }>(
            metadata.machineId, 'codex-archive-session',
            { sessionId, nativeSessionId: metadata.codexSessionId ?? undefined }, 120_000,
        );
        // Its process is already gone, so there is no stop to confirm: archive it in Happy whatever
        // became of its native history, or it stays listed as disconnected (a resumed original, say).
        if (processGone) return archiveWithoutProcess(result?.success ? undefined : result?.error ?? 'native-archive-failed');
        // Missing native identity prevents daemon archival, not an acknowledged session stop.
        if (stopped.success && !result?.success && [
            'session-identity-unavailable', 'session-provider-mismatch', 'native-session-id-unavailable',
        ].includes(result?.error ?? '')) {
            return { success: true, nativeArchiveError: result?.error };
        }
        if (result?.stopped === false || (!stopped.success && result?.stopped !== true)) {
            return { success: false, message: result?.error ?? 'stop-not-confirmed' };
        }
        if (!result?.success) return { success: true, nativeArchiveError: result?.error ?? 'native-archive-failed' };
        try {
            await persistArchivedLifecycle(sessionId);
        } catch (error) {
            // Native history has moved and the stop is confirmed; do not restore active state.
            const message = error instanceof Error ? error.message : 'unknown-error';
            return { success: true, nativeArchiveError: `archive-metadata-update-failed: ${message}` };
        }
        return { success: true };
    } catch (error) {
        const rawMessage = error instanceof Error ? error.message : 'native-archive-failed';
        // Archive callers tolerate missing session RPCs, but not an unavailable daemon.
        const message = processGone && isRpcMethodNotAvailable(rawMessage) ? 'daemon-rpc-unavailable' : rawMessage;
        // Its machine is unreachable too: archive it in Happy now; native history stays where it is.
        if (processGone) return archiveWithoutProcess(message);
        return stopped.success ? { success: true, nativeArchiveError: message } : { success: false, message };
    }
}

/**
 * Permanently delete a session from the server
 * This will remove the session and all its associated data (messages, usage reports, access keys)
 * The session should be inactive/archived before deletion
 */
export async function sessionDelete(sessionId: string): Promise<{ success: boolean; message?: string }> {
    try {
        const response = await apiSocket.request(`/v1/sessions/${sessionId}`, {
            method: 'DELETE'
        });

        if (response.ok) {
            const result = await response.json();
            sync.clearSessionAppearance(sessionId);
            return { success: true };
        } else {
            const error = await response.text();
            return {
                success: false,
                message: error || 'Failed to delete session'
            };
        }
    } catch (error) {
        return {
            success: false,
            message: error instanceof Error ? error.message : 'Unknown error'
        };
    }
}

/**
 * Get user messages with UUIDs from a Claude session
 * Used for the duplicate/fork feature to let users select a point to fork from
 */
export async function machineGetClaudeSessionUserMessages(
    machineId: string,
    claudeSessionId: string,
    options?: { limit?: number; beforeIndex?: number; timeoutMs?: number }
): Promise<UserMessagePage & { projectId: string }> {
    const timeoutMs = options?.timeoutMs ?? 15000;
    const limit = options?.limit ?? 100;

    const rpcPromise = apiSocket.machineRPC<any, { sessionId: string; limit: number; beforeIndex?: number; preview: boolean }>(
        machineId,
        'claude-session-user-messages',
        { sessionId: claudeSessionId, limit, beforeIndex: options?.beforeIndex, preview: true }
    );

    const timeoutPromise = new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('Request timed out')), timeoutMs);
    });

    const result = await Promise.race([rpcPromise, timeoutPromise]);

    if (!result) {
        throw new Error('RPC returned empty response');
    }
    if (result.error) {
        throw new Error(result.error);
    }
    if (!Array.isArray(result.messages)) {
        return { messages: [], hasMore: false, nextBeforeIndex: null, projectId: result.projectId || '' };
    }
    return {
        messages: result.messages,
        hasMore: result.hasMore === true,
        nextBeforeIndex: typeof result.nextBeforeIndex === 'number' ? result.nextBeforeIndex : null,
        projectId: result.projectId,
    };
}

export async function machineResolveClaudeForkTarget(machineId: string, claudeSessionId: string, text: string, createdAt: number): Promise<ResolvedForkTarget | null> {
    const result = await apiSocket.machineRPC<any, { sessionId: string; text: string; createdAt: number }>(machineId, 'claude-resolve-fork-target', { sessionId: claudeSessionId, text, createdAt });
    if (result?.error) throw new Error(result.error);
    return result?.message ?? null;
}

export async function machineGetClaudeSessionUserMessage(machineId: string, claudeSessionId: string, uuid: string): Promise<UserMessageWithUuid | null> {
    const result = await apiSocket.machineRPC<any, { sessionId: string; uuid: string }>(machineId, 'claude-session-user-message', { sessionId: claudeSessionId, uuid });
    if (result?.error) throw new Error(result.error);
    return result?.message ?? null;
}

/**
 * Duplicate (fork and truncate) a Claude session
 * Creates a new session that is a copy of the original up to the specified point
 */
export async function machineDuplicateClaudeSession(
    machineId: string,
    claudeSessionId: string,
    truncateBeforeUuid: string,
    options?: { timeoutMs?: number }
): Promise<{ success: boolean; newSessionId?: string; errorMessage?: string }> {
    const timeoutMs = options?.timeoutMs ?? 90000; // Longer timeout for fork + truncate operation

    try {
        const rpcPromise = apiSocket.machineRPC<any, { sessionId: string; truncateBeforeUuid: string }>(
            machineId,
            'claude-duplicate-session',
            { sessionId: claudeSessionId, truncateBeforeUuid }
        );

        const timeoutPromise = new Promise<never>((_, reject) => {
            setTimeout(() => reject(new Error('Request timed out')), timeoutMs);
        });

        const result = await Promise.race([rpcPromise, timeoutPromise]);

        if (!result) {
            return { success: false, errorMessage: 'RPC returned empty response' };
        }
        if (result.error) {
            return { success: false, errorMessage: result.error };
        }
        return {
            success: result.success ?? false,
            newSessionId: result.newSessionId,
            errorMessage: result.errorMessage
        };
    } catch (error) {
        // Catch RPC errors (method not found, timeout, etc.)
        return {
            success: false,
            errorMessage: error instanceof Error ? error.message : 'Unknown RPC error'
        };
    }
}

/**
 * Fork a Claude session without truncation
 * Creates a new session that is a full copy of the original
 */
export async function machineForkClaudeSession(
    machineId: string,
    claudeSessionId: string,
    options?: { timeoutMs?: number }
): Promise<{ success: boolean; newSessionId?: string; errorMessage?: string }> {
    const timeoutMs = options?.timeoutMs ?? 90000;

    try {
        const rpcPromise = apiSocket.machineRPC<any, { sessionId: string }>(
            machineId,
            'claude-fork-session',
            { sessionId: claudeSessionId }
        );

        const timeoutPromise = new Promise<never>((_, reject) => {
            setTimeout(() => reject(new Error('Request timed out')), timeoutMs);
        });

        const result = await Promise.race([rpcPromise, timeoutPromise]);

        if (!result) {
            return { success: false, errorMessage: 'RPC returned empty response' };
        }
        if (result.error) {
            return { success: false, errorMessage: result.error };
        }
        return {
            success: result.success ?? false,
            newSessionId: result.newSessionId,
            errorMessage: result.errorMessage
        };
    } catch (error) {
        return {
            success: false,
            errorMessage: error instanceof Error ? error.message : 'Unknown RPC error'
        };
    }
}

// --- Gemini session operations ---

/**
 * Get user messages from a Gemini session
 */
export async function machineGetGeminiSessionUserMessages(
    machineId: string,
    sessionId: string,
    options?: { limit?: number; beforeIndex?: number; timeoutMs?: number }
): Promise<UserMessagePage> {
    const timeoutMs = options?.timeoutMs ?? 15000;
    const limit = options?.limit ?? 100;

    const rpcPromise = apiSocket.machineRPC<any, { sessionId: string; limit: number; beforeIndex?: number; preview: boolean }>(
        machineId,
        'gemini-session-user-messages',
        { sessionId, limit, beforeIndex: options?.beforeIndex, preview: true }
    );

    const timeoutPromise = new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('Request timed out')), timeoutMs);
    });

    const result = await Promise.race([rpcPromise, timeoutPromise]);

    if (!result) {
        throw new Error('RPC returned empty response');
    }
    if (result.error) {
        throw new Error(result.error);
    }
    return {
        messages: Array.isArray(result.messages) ? result.messages : [],
        hasMore: result.hasMore === true,
        nextBeforeIndex: typeof result.nextBeforeIndex === 'number' ? result.nextBeforeIndex : null,
    };
}

export async function machineResolveGeminiForkTarget(machineId: string, sessionId: string, text: string, createdAt: number): Promise<ResolvedForkTarget | null> {
    const result = await apiSocket.machineRPC<any, { sessionId: string; text: string; createdAt: number }>(machineId, 'gemini-resolve-fork-target', { sessionId, text, createdAt });
    if (result?.error) throw new Error(result.error);
    return result?.message ?? null;
}

export async function machineGetGeminiSessionUserMessage(machineId: string, sessionId: string, uuid: string): Promise<UserMessageWithUuid | null> {
    const result = await apiSocket.machineRPC<any, { sessionId: string; uuid: string }>(machineId, 'gemini-session-user-message', { sessionId, uuid });
    if (result?.error) throw new Error(result.error);
    return result?.message ?? null;
}

/**
 * Duplicate (fork and truncate) a Gemini session
 */
export async function machineDuplicateGeminiSession(
    machineId: string,
    sessionId: string,
    truncateBeforeUuid: string,
    options?: { timeoutMs?: number }
): Promise<{ success: boolean; newSessionId?: string; errorMessage?: string }> {
    const timeoutMs = options?.timeoutMs ?? 90000;

    try {
        const rpcPromise = apiSocket.machineRPC<any, { sessionId: string; truncateBeforeUuid: string }>(
            machineId,
            'gemini-duplicate-session',
            { sessionId, truncateBeforeUuid }
        );

        const timeoutPromise = new Promise<never>((_, reject) => {
            setTimeout(() => reject(new Error('Request timed out')), timeoutMs);
        });

        const result = await Promise.race([rpcPromise, timeoutPromise]);

        if (!result) {
            return { success: false, errorMessage: 'RPC returned empty response' };
        }
        if (result.error) {
            return { success: false, errorMessage: result.error };
        }
        return {
            success: result.success ?? false,
            newSessionId: result.newSessionId,
            errorMessage: result.errorMessage
        };
    } catch (error) {
        return {
            success: false,
            errorMessage: error instanceof Error ? error.message : 'Unknown RPC error'
        };
    }
}

/**
 * Fork a Gemini session without truncation (resume)
 */
export async function machineForkGeminiSession(
    machineId: string,
    sessionId: string,
    options?: { timeoutMs?: number }
): Promise<{ success: boolean; newSessionId?: string; errorMessage?: string }> {
    const timeoutMs = options?.timeoutMs ?? 90000;

    try {
        const rpcPromise = apiSocket.machineRPC<any, { sessionId: string }>(
            machineId,
            'gemini-fork-session',
            { sessionId }
        );

        const timeoutPromise = new Promise<never>((_, reject) => {
            setTimeout(() => reject(new Error('Request timed out')), timeoutMs);
        });

        const result = await Promise.race([rpcPromise, timeoutPromise]);

        if (!result) {
            return { success: false, errorMessage: 'RPC returned empty response' };
        }
        if (result.error) {
            return { success: false, errorMessage: result.error };
        }
        return {
            success: result.success ?? false,
            newSessionId: result.newSessionId,
            errorMessage: result.errorMessage
        };
    } catch (error) {
        return {
            success: false,
            errorMessage: error instanceof Error ? error.message : 'Unknown RPC error'
        };
    }
}

// --- Codex session operations ---

/**
 * Get user messages from a Codex session
 */
export async function machineGetCodexSessionUserMessages(
    machineId: string,
    codexSessionId: string,
    options?: { limit?: number; beforeIndex?: number; timeoutMs?: number }
): Promise<UserMessagePage> {
    const timeoutMs = options?.timeoutMs ?? 15000;
    const limit = options?.limit ?? 100;

    const rpcPromise = apiSocket.machineRPC<any, { codexSessionId: string; limit: number; beforeIndex?: number; preview: boolean }>(
        machineId,
        'codex-session-user-messages',
        { codexSessionId, limit, beforeIndex: options?.beforeIndex, preview: true }
    );

    const timeoutPromise = new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('Request timed out')), timeoutMs);
    });

    const result = await Promise.race([rpcPromise, timeoutPromise]);

    if (!result) {
        throw new Error('RPC returned empty response');
    }
    if (result.error) {
        throw new Error(result.error);
    }
    return {
        messages: Array.isArray(result.messages) ? result.messages : [],
        hasMore: result.hasMore === true,
        nextBeforeIndex: typeof result.nextBeforeIndex === 'number' ? result.nextBeforeIndex : null,
    };
}

export async function machineResolveCodexForkTarget(machineId: string, codexSessionId: string, text: string, createdAt: number): Promise<ResolvedForkTarget | null> {
    const result = await apiSocket.machineRPC<any, { codexSessionId: string; text: string; createdAt: number }>(machineId, 'codex-resolve-fork-target', { codexSessionId, text, createdAt });
    if (result?.error) throw new Error(result.error);
    return result?.message ?? null;
}

export async function machineGetCodexSessionUserMessage(machineId: string, codexSessionId: string, uuid: string): Promise<UserMessageWithUuid | null> {
    const result = await apiSocket.machineRPC<any, { codexSessionId: string; uuid: string }>(machineId, 'codex-session-user-message', { codexSessionId, uuid });
    if (result?.error) throw new Error(result.error);
    return result?.message ?? null;
}

/**
 * Duplicate (fork and truncate) a Codex session
 */
export async function machineDuplicateCodexSession(
    machineId: string,
    codexSessionId: string,
    truncateBeforeUuid: string,
    options?: { timeoutMs?: number; borrowArchived?: boolean }
): Promise<{ success: boolean; newFilePath?: string; errorMessage?: string }> {
    const timeoutMs = options?.timeoutMs ?? 120000;

    try {
        const result = await apiSocket.machineRPC<any, { codexSessionId: string; truncateBeforeUuid: string; borrowArchived?: boolean }>(
            machineId,
            'codex-duplicate-session',
            { codexSessionId, truncateBeforeUuid, borrowArchived: options?.borrowArchived },
            timeoutMs
        );

        if (!result) {
            return { success: false, errorMessage: 'RPC returned empty response' };
        }
        if (result.error) {
            return { success: false, errorMessage: result.error };
        }
        return {
            success: result.success ?? false,
            newFilePath: result.newFilePath,
            errorMessage: result.errorMessage
        };
    } catch (error) {
        return {
            success: false,
            errorMessage: error instanceof Error ? error.message : 'Unknown RPC error'
        };
    }
}

/**
 * Fork a Codex session without truncation (resume)
 */
export async function machineForkCodexSession(
    machineId: string,
    codexSessionId: string,
    /**
     * For natively archived history: `restoreArchived` unarchives it for good (resuming the entry),
     * `borrowArchived` only for the fork, archiving it again afterwards (copying it).
     */
    options?: { timeoutMs?: number; restoreArchived?: boolean; borrowArchived?: boolean }
): Promise<{ success: boolean; newFilePath?: string; errorMessage?: string }> {
    const timeoutMs = options?.timeoutMs ?? 120000;

    try {
        const result = await apiSocket.machineRPC<any, { codexSessionId: string; restoreArchived?: boolean; borrowArchived?: boolean }>(
            machineId,
            'codex-fork-session',
            { codexSessionId, restoreArchived: options?.restoreArchived, borrowArchived: options?.borrowArchived },
            timeoutMs
        );

        if (!result) {
            return { success: false, errorMessage: 'RPC returned empty response' };
        }
        if (result.error) {
            return { success: false, errorMessage: result.error };
        }
        return {
            success: result.success ?? false,
            newFilePath: result.newFilePath,
            errorMessage: result.errorMessage
        };
    } catch (error) {
        return {
            success: false,
            errorMessage: error instanceof Error ? error.message : 'Unknown RPC error'
        };
    }
}

// --- Qoder session operations ---
// Each takes the build (Qoder or Qoder CN) whose conversations, models and texts it reaches.

/**
 * Copy a Qoder conversation into a new Qoder session (ACP session/fork in the session's directory)
 */
export async function machineForkQoderSession(
    machineId: string,
    sessionId: string,
    directory: string,
    build: QoderBuild | undefined
): Promise<{ success: boolean; newSessionId?: string; errorMessage?: string }> {
    try {
        const result = await apiSocket.machineRPC<any, { sessionId: string; directory: string; build?: QoderBuild }>(
            machineId,
            'qoder-fork-session',
            { sessionId, directory, build },
            60000
        );

        if (!result) {
            return { success: false, errorMessage: 'RPC returned empty response' };
        }
        if (result.error) {
            return { success: false, errorMessage: result.error };
        }
        return {
            success: result.success ?? false,
            newSessionId: result.newSessionId,
            errorMessage: result.errorMessage
        };
    } catch (error) {
        return {
            success: false,
            errorMessage: error instanceof Error ? error.message : 'Unknown RPC error'
        };
    }
}

/**
 * Copy an Antigravity conversation into a new agy session on the machine. agy has no fork of its
 * own, so the CLI copies the conversation on disk; the stopped and running cases are the same.
 */
export async function machineForkAntigravitySession(
    machineId: string,
    sessionId: string
): Promise<{ success: boolean; newSessionId?: string; errorMessage?: string }> {
    try {
        const result = await apiSocket.machineRPC<any, { sessionId: string }>(
            machineId,
            'antigravity-fork-session',
            { sessionId },
            60000
        );
        if (!result) {
            return { success: false, errorMessage: 'RPC returned empty response' };
        }
        if (result.error) {
            return { success: false, errorMessage: result.error };
        }
        return {
            success: result.success ?? false,
            newSessionId: result.newSessionId,
            errorMessage: result.errorMessage
        };
    } catch (error) {
        return {
            success: false,
            errorMessage: error instanceof Error ? error.message : 'Unknown RPC error'
        };
    }
}

/**
 * Duplicate a Qoder conversation up to, not including, the user message `truncateBeforeUuid`
 */
export async function machineDuplicateQoderSession(
    machineId: string,
    sessionId: string,
    directory: string,
    truncateBeforeUuid: string,
    build: QoderBuild | undefined
): Promise<{ success: boolean; newSessionId?: string; errorMessage?: string }> {
    try {
        const result = await apiSocket.machineRPC<any, { sessionId: string; directory: string; truncateBeforeUuid: string; build?: QoderBuild }>(
            machineId, 'qoder-duplicate-session', { sessionId, directory, truncateBeforeUuid, build }, 60000
        );
        if (!result) return { success: false, errorMessage: 'RPC returned empty response' };
        if (result.error) return { success: false, errorMessage: result.error };
        return { success: result.success ?? false, newSessionId: result.newSessionId, errorMessage: result.errorMessage };
    } catch (error) {
        return { success: false, errorMessage: error instanceof Error ? error.message : 'Unknown RPC error' };
    }
}

export async function machineGetQoderSessionUserMessages(
    machineId: string,
    sessionId: string,
    build: QoderBuild | undefined,
    options?: { limit?: number; beforeIndex?: number }
): Promise<UserMessagePage> {
    const result = await apiSocket.machineRPC<any, { sessionId: string; build?: QoderBuild; limit: number; beforeIndex?: number; preview: boolean }>(
        machineId, 'qoder-session-user-messages', { sessionId, build, limit: options?.limit ?? 100, beforeIndex: options?.beforeIndex, preview: true }, 15000
    );
    if (!result) throw new Error('RPC returned empty response');
    if (result.error) throw new Error(result.error);
    return {
        messages: Array.isArray(result.messages) ? result.messages : [],
        hasMore: result.hasMore === true,
        nextBeforeIndex: typeof result.nextBeforeIndex === 'number' ? result.nextBeforeIndex : null,
    };
}

export async function machineResolveQoderForkTarget(machineId: string, sessionId: string, build: QoderBuild | undefined, text: string, createdAt: number): Promise<ResolvedForkTarget | null> {
    const result = await apiSocket.machineRPC<any, { sessionId: string; build?: QoderBuild; text: string; createdAt: number }>(machineId, 'qoder-resolve-fork-target', { sessionId, build, text, createdAt });
    if (result?.error) throw new Error(result.error);
    return result?.message ?? null;
}

export async function machineGetQoderSessionUserMessage(machineId: string, sessionId: string, build: QoderBuild | undefined, uuid: string): Promise<UserMessageWithUuid | null> {
    const result = await apiSocket.machineRPC<any, { sessionId: string; build?: QoderBuild; uuid: string }>(machineId, 'qoder-session-user-message', { sessionId, build, uuid });
    if (result?.error) throw new Error(result.error);
    return result?.message ?? null;
}

/** Copy an Antigravity conversation up to (not including) a user message, for the duplicate and fork-from-message features. */
export async function machineDuplicateAntigravitySession(
    machineId: string,
    sessionId: string,
    truncateBeforeUuid: string
): Promise<{ success: boolean; newSessionId?: string; errorMessage?: string }> {
    try {
        const result = await apiSocket.machineRPC<any, { sessionId: string; truncateBeforeUuid: string }>(
            machineId, 'antigravity-duplicate-session', { sessionId, truncateBeforeUuid }, 60000
        );
        if (!result) return { success: false, errorMessage: 'RPC returned empty response' };
        if (result.error) return { success: false, errorMessage: result.error };
        return { success: result.success ?? false, newSessionId: result.newSessionId, errorMessage: result.errorMessage };
    } catch (error) {
        return { success: false, errorMessage: error instanceof Error ? error.message : 'Unknown RPC error' };
    }
}

/**
 * List the Antigravity conversations saved on a machine
 */
export async function machineListAntigravitySessions(
    machineId: string,
    options?: { offset?: number; limit?: number; query?: string; waitForRefresh?: boolean }
): Promise<{ sessions: AgentSessionIndexEntry[]; total: number; fromCache?: boolean }> {
    const result = await apiSocket.machineRPC<any, { offset?: number; limit?: number; query?: string; waitForRefresh?: boolean }>(
        machineId, 'antigravity-list-sessions', { offset: options?.offset, limit: options?.limit, query: options?.query, waitForRefresh: options?.waitForRefresh }, 30000
    );
    if (!result) throw new Error('RPC returned empty response');
    if (result.error) throw new Error(result.error);
    if (!Array.isArray(result.sessions)) return { sessions: [], total: 0 };
    const sessions: AgentSessionIndexEntry[] = result.sessions.map((s: any) => ({ ...s, agent: 'antigravity' as const }));
    return { sessions, total: typeof result.total === 'number' ? result.total : sessions.length, fromCache: result.fromCache };
}

/** The tail of an Antigravity conversation, read from agy's transcript on the machine. */
export async function machineGetAntigravitySessionPreview(
    machineId: string,
    sessionId: string,
    options?: { limit?: number }
): Promise<{ messages: SessionPreviewMessage[] }> {
    const result = await apiSocket.machineRPC<any, { sessionId: string; limit: number }>(
        machineId, 'antigravity-session-preview', { sessionId, limit: options?.limit ?? 10 }, 10000
    );
    if (!result) throw new Error('RPC returned empty response');
    if (result.error) throw new Error(result.error);
    return { messages: Array.isArray(result.messages) ? result.messages : [] };
}

export async function machineGetAntigravitySessionUserMessages(
    machineId: string,
    sessionId: string,
    options?: { limit?: number; beforeIndex?: number }
): Promise<UserMessagePage> {
    const result = await apiSocket.machineRPC<any, { sessionId: string; limit: number; beforeIndex?: number; preview: boolean }>(
        machineId, 'antigravity-session-user-messages', { sessionId, limit: options?.limit ?? 100, beforeIndex: options?.beforeIndex, preview: true }, 15000
    );
    if (!result) throw new Error('RPC returned empty response');
    if (result.error) throw new Error(result.error);
    return {
        messages: Array.isArray(result.messages) ? result.messages : [],
        hasMore: result.hasMore === true,
        nextBeforeIndex: typeof result.nextBeforeIndex === 'number' ? result.nextBeforeIndex : null,
    };
}

export async function machineResolveAntigravityForkTarget(machineId: string, sessionId: string, text: string, createdAt: number): Promise<ResolvedForkTarget | null> {
    const result = await apiSocket.machineRPC<any, { sessionId: string; text: string; createdAt: number }>(machineId, 'antigravity-resolve-fork-target', { sessionId, text, createdAt });
    if (result?.error) throw new Error(result.error);
    return result?.message ?? null;
}

export async function machineGetAntigravitySessionUserMessage(machineId: string, sessionId: string, uuid: string): Promise<UserMessageWithUuid | null> {
    const result = await apiSocket.machineRPC<any, { sessionId: string; uuid: string }>(machineId, 'antigravity-session-user-message', { sessionId, uuid });
    if (result?.error) throw new Error(result.error);
    return result?.message ?? null;
}

/**
 * Copy a DeepSeek session into a new dsh session on the machine, through its last completed turn or,
 * with `truncateBeforeUuid`, up to (not including) that user message. dsh's fork is not on ACP, so
 * the CLI writes the copy on disk; the stopped and running cases are the same.
 */
export async function machineForkDeepSeekSession(
    machineId: string,
    sessionId: string,
    truncateBeforeUuid?: string
): Promise<{ success: boolean; newSessionId?: string; errorMessage?: string }> {
    try {
        const result = truncateBeforeUuid
            ? await apiSocket.machineRPC<any, { sessionId: string; truncateBeforeUuid: string }>(machineId, 'deepseek-duplicate-session', { sessionId, truncateBeforeUuid }, 60000)
            : await apiSocket.machineRPC<any, { sessionId: string }>(machineId, 'deepseek-fork-session', { sessionId }, 60000);
        if (!result) return { success: false, errorMessage: 'RPC returned empty response' };
        if (result.error) return { success: false, errorMessage: result.error };
        return { success: result.success ?? false, newSessionId: result.newSessionId, errorMessage: result.errorMessage };
    } catch (error) {
        return { success: false, errorMessage: error instanceof Error ? error.message : 'Unknown RPC error' };
    }
}

export async function machineGetDeepSeekSessionUserMessages(
    machineId: string,
    sessionId: string,
    options?: { limit?: number; beforeIndex?: number }
): Promise<UserMessagePage> {
    const result = await apiSocket.machineRPC<any, { sessionId: string; limit: number; beforeIndex?: number; preview: boolean }>(
        machineId, 'deepseek-session-user-messages', { sessionId, limit: options?.limit ?? 100, beforeIndex: options?.beforeIndex, preview: true }, 15000
    );
    if (!result) throw new Error('RPC returned empty response');
    if (result.error) throw new Error(result.error);
    return {
        messages: Array.isArray(result.messages) ? result.messages : [],
        hasMore: result.hasMore === true,
        nextBeforeIndex: typeof result.nextBeforeIndex === 'number' ? result.nextBeforeIndex : null,
    };
}

export async function machineResolveDeepSeekForkTarget(machineId: string, sessionId: string, text: string, createdAt: number): Promise<ResolvedForkTarget | null> {
    const result = await apiSocket.machineRPC<any, { sessionId: string; text: string; createdAt: number }>(machineId, 'deepseek-resolve-fork-target', { sessionId, text, createdAt });
    if (result?.error) throw new Error(result.error);
    return result?.message ?? null;
}

export async function machineGetDeepSeekSessionUserMessage(machineId: string, sessionId: string, uuid: string): Promise<UserMessageWithUuid | null> {
    const result = await apiSocket.machineRPC<any, { sessionId: string; uuid: string }>(machineId, 'deepseek-session-user-message', { sessionId, uuid });
    if (result?.error) throw new Error(result.error);
    return result?.message ?? null;
}

/**
 * List the DeepSeek Harness conversations saved on a machine
 */
export async function machineListDeepSeekSessions(
    machineId: string,
    options?: { offset?: number; limit?: number; query?: string; waitForRefresh?: boolean }
): Promise<{ sessions: AgentSessionIndexEntry[]; total: number; fromCache?: boolean }> {
    const result = await apiSocket.machineRPC<any, { offset?: number; limit?: number; query?: string; waitForRefresh?: boolean }>(
        machineId, 'deepseek-list-sessions', { offset: options?.offset, limit: options?.limit, query: options?.query, waitForRefresh: options?.waitForRefresh }, 30000
    );
    if (!result) throw new Error('RPC returned empty response');
    if (result.error) throw new Error(result.error);
    if (!Array.isArray(result.sessions)) return { sessions: [], total: 0 };
    const sessions: AgentSessionIndexEntry[] = result.sessions.map((s: any) => ({ ...s, agent: 'deepseek' as const }));
    return { sessions, total: typeof result.total === 'number' ? result.total : sessions.length, fromCache: result.fromCache };
}

/** The tail of a DeepSeek Harness conversation, read from dsh's transcript on the machine. */
export async function machineGetDeepSeekSessionPreview(
    machineId: string,
    sessionId: string,
    options?: { limit?: number }
): Promise<{ messages: SessionPreviewMessage[] }> {
    const result = await apiSocket.machineRPC<any, { sessionId: string; limit: number }>(
        machineId, 'deepseek-session-preview', { sessionId, limit: options?.limit ?? 10 }, 10000
    );
    if (!result) throw new Error('RPC returned empty response');
    if (result.error) throw new Error(result.error);
    return { messages: Array.isArray(result.messages) ? result.messages : [] };
}

/**
 * List the Qoder conversations saved on a machine
 */
export async function machineListQoderSessions(
    machineId: string,
    build: QoderBuild,
    options?: { offset?: number; limit?: number; query?: string; waitForRefresh?: boolean }
): Promise<{ sessions: AgentSessionIndexEntry[]; total: number; fromCache?: boolean }> {
    const result = await apiSocket.machineRPC<any, { build: QoderBuild; offset?: number; limit?: number; query?: string; waitForRefresh?: boolean }>(
        machineId, 'qoder-list-sessions', { build, offset: options?.offset, limit: options?.limit, query: options?.query, waitForRefresh: options?.waitForRefresh }, 30000
    );
    if (!result) throw new Error('RPC returned empty response');
    if (result.error) throw new Error(result.error);
    if (!Array.isArray(result.sessions)) return { sessions: [], total: 0 };
    const sessions: AgentSessionIndexEntry[] = result.sessions.map((s: any) => ({ ...s, agent: 'qoder' as const, qoderBuild: build }));
    return { sessions, total: typeof result.total === 'number' ? result.total : sessions.length, fromCache: result.fromCache };
}

export async function machineGetQoderSessionPreview(
    machineId: string,
    sessionId: string,
    // undefined: the machine's default build, which orchestrator tasks run on
    build: QoderBuild | undefined,
    options?: { limit?: number }
): Promise<{ messages: SessionPreviewMessage[] }> {
    const result = await apiSocket.machineRPC<any, { sessionId: string; build?: QoderBuild; limit: number }>(
        machineId, 'qoder-session-preview', { sessionId, build, limit: options?.limit ?? 10 }, 10000
    );
    if (!result) throw new Error('RPC returned empty response');
    if (result.error) throw new Error(result.error);
    return { messages: Array.isArray(result.messages) ? result.messages : [] };
}

/** Model code → description from Qoder's text bundle, per language it carries. */
export type QoderModelDescriptions = { version: string; en: Record<string, string>; zh: Record<string, string> };

/** Lists the models `agent` offers on the machine, as its CLI lists them (the same for every agent). */
export async function machineListAgentModels(
    machineId: string,
    agent: ModelListingAgent,
    options?: { refresh?: boolean },
): Promise<{ success: boolean; models?: AgentModel[]; errorMessage?: string }> {
    try {
        // A cached list answers at once; a new one can take a while (Codex may first come through npx)
        const params = options?.refresh ? { agent, refresh: true } : { agent };
        const result = await apiSocket.machineRPC<any, { agent: ModelListingAgent; refresh?: boolean }>(machineId, 'agent-list-models', params, 200000);
        if (!result) return { success: false, errorMessage: 'RPC returned empty response' };
        if (result.error) return { success: false, errorMessage: result.error };
        const models = AgentModelListSchema.safeParse(result.models);
        if (!result.success || !models.success) return { success: false, errorMessage: result.errorMessage ?? 'Invalid model list' };
        return { success: true, models: models.data };
    } catch (error) {
        return { success: false, errorMessage: error instanceof Error ? error.message : 'Unknown RPC error' };
    }
}

/** `cache` reads what qodercli last downloaded; `latest` downloads Qoder's current text bundle. */
export async function machineQoderModelDescriptions(machineId: string, build: QoderBuild, source: 'cache' | 'latest'): Promise<QoderModelDescriptions | null> {
    try {
        const result = await apiSocket.machineRPC<any, { build: QoderBuild; source: string }>(machineId, 'qoder-model-descriptions', { build, source }, 30000);
        return result?.success ? result.descriptions : null;
    } catch {
        return null;
    }
}

export type ProjectConfigRpcErrorKind = 'offline' | 'cliTooOld' | 'invalidResponse' | 'failed';

export type ProjectConfigInspectResult =
    | { ok: true; snapshot: ProjectConfigInspectResponse }
    | { ok: false; errorKind: ProjectConfigRpcErrorKind; errorMessage: string };

export type ProjectConfigMutateResult =
    | { ok: true; changed: boolean; snapshot: ProjectConfigInspectResponse }
    | {
        ok: false;
        errorKind: ProjectConfigRpcErrorKind | 'mutateError';
        code?: ProjectConfigMutateErrorCode;
        errorMessage: string;
    };

function classifyProjectConfigRpcError(error: unknown): {
    errorKind: ProjectConfigRpcErrorKind;
    errorMessage: string;
} {
    const message = error instanceof Error ? error.message : String(error ?? '');
    const lower = message.toLowerCase();

    if (
        isRpcMethodNotAvailable(message)
        || lower.includes('method not found')
        || lower.includes('not registered')
        || lower.includes('unknown rpc')
        || lower.includes('unsupported rpc')
    ) {
        return {
            errorKind: 'cliTooOld',
            errorMessage: message || 'This machine is running an older Happy CLI that does not support project configuration inspection.',
        };
    }

    if (
        lower.includes('offline')
        || lower.includes('disconnected')
        || lower.includes('not connected')
        || lower.includes('socket')
        || lower.includes('timed out')
        || lower.includes('timeout')
        || lower.includes('no encryption found')
    ) {
        return {
            errorKind: 'offline',
            errorMessage: message || 'Machine is offline or unreachable.',
        };
    }

    return {
        errorKind: 'failed',
        errorMessage: message || 'Failed to communicate with machine.',
    };
}

/**
 * Inspect native agent configuration files on a machine for a given project directory
 * (Claude memories, instruction files, directory trust, permission rules, repo MCPs, skills).
 */
export async function machineProjectConfigInspect(
    machineId: string,
    directory: string,
    timeoutMs: number = 15_000,
): Promise<ProjectConfigInspectResult> {
    const reqParsed = ProjectConfigInspectRequestSchema.safeParse({ directory });
    if (!reqParsed.success) {
        return {
            ok: false,
            errorKind: 'failed',
            errorMessage: 'Invalid project directory.',
        };
    }

    try {
        const raw = await apiSocket.machineRPC<unknown, ProjectConfigInspectRequest>(
            machineId,
            PROJECT_CONFIG_INSPECT_RPC,
            reqParsed.data,
            timeoutMs,
        );
        if (raw && typeof raw === 'object' && 'error' in raw && typeof (raw as { error?: unknown }).error === 'string') {
            const errMsg = (raw as { error: string }).error;
            if (isRpcMethodNotAvailable(errMsg)) {
                return { ok: false, errorKind: 'cliTooOld', errorMessage: errMsg };
            }
            return { ok: false, errorKind: 'failed', errorMessage: errMsg };
        }
        const parsed = ProjectConfigInspectResponseSchema.safeParse(raw);
        if (!parsed.success) {
            return {
                ok: false,
                errorKind: 'invalidResponse',
                errorMessage: 'Received an unexpected project configuration payload from CLI.',
            };
        }
        return { ok: true, snapshot: parsed.data };
    } catch (error) {
        const classified = classifyProjectConfigRpcError(error);
        return { ok: false, ...classified };
    }
}

/**
 * Apply a project configuration mutation on a machine and return the refreshed snapshot.
 */
export async function machineProjectConfigMutate(
    machineId: string,
    directory: string,
    action: ProjectConfigMutateAction,
    timeoutMs: number = 15_000,
): Promise<ProjectConfigMutateResult> {
    const reqParsed = ProjectConfigMutateRequestSchema.safeParse({ directory, action });
    if (!reqParsed.success) {
        return {
            ok: false,
            errorKind: 'failed',
            errorMessage: 'Invalid project configuration mutation request.',
        };
    }

    try {
        const raw = await apiSocket.machineRPC<unknown, ProjectConfigMutateRequest>(
            machineId,
            PROJECT_CONFIG_MUTATE_RPC,
            reqParsed.data,
            timeoutMs,
        );
        const parsed = ProjectConfigMutateResponseSchema.safeParse(raw);
        if (!parsed.success) {
            if (raw && typeof raw === 'object' && 'error' in raw && typeof (raw as { error?: unknown }).error === 'string') {
                const errMsg = (raw as { error: string }).error;
                if (isRpcMethodNotAvailable(errMsg)) {
                    return { ok: false, errorKind: 'cliTooOld', errorMessage: errMsg };
                }
                return { ok: false, errorKind: 'failed', errorMessage: errMsg };
            }
            return {
                ok: false,
                errorKind: 'invalidResponse',
                errorMessage: 'Received an unexpected mutation response from CLI.',
            };
        }
        if (!parsed.data.ok) {
            return {
                ok: false,
                errorKind: 'mutateError',
                code: parsed.data.code,
                errorMessage: parsed.data.error,
            };
        }
        return {
            ok: true,
            changed: parsed.data.changed,
            snapshot: parsed.data.snapshot,
        };
    } catch (error) {
        const classified = classifyProjectConfigRpcError(error);
        return { ok: false, ...classified };
    }
}

// Export types for external use
export type {
    SessionBashRequest,
    SessionBashResponse,
    SessionReadFileResponse,
    SessionWriteFileResponse,
    SessionListDirectoryResponse,
    DirectoryEntry,
    SessionGetDirectoryTreeResponse,
    TreeNode,
    SessionRipgrepResponse,
    SessionKillResponse
};
