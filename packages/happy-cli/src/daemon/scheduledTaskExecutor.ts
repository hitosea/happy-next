import { existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import axios from 'axios';
import { logger } from '@/ui/logger';
import type { SpawnSessionOptions, SpawnSessionResult } from '@/modules/common/registerCommonHandlers';
import {
    buildScheduledEffectivePrompt,
    HAPPY_SCHEDULED_TASK_BOOTSTRAP_ENV,
    writeScheduledTaskBootstrap,
} from '@/scheduledTasks/bootstrap';
import {
    sealScheduledRunResult,
    type ScheduledTaskEnvelopeOpener,
} from '@/scheduledTasks/seal';
import {
    buildWakeEnvironmentVariables,
    deleteHibernatedSessionSnapshot,
    readHibernatedSessionSnapshot,
    readPersistentResumeSnapshot,
    type HibernatedSessionSnapshot,
} from '@/daemon/hibernatedSessions';
import { pickLatestNativeSessionId, readSessionBinding, type SessionBinding } from '@/daemon/sessionBinding';
import { findClaudeProjectId } from '@/claude/utils/claudeSessionIndex';
import { findCodexSessionFile } from '@/codex/utils/codexSessionReader';
import { restoreCodexSession } from '@/daemon/executeSessionArchive';
import type {
    ScheduledTaskCancelPayload,
    ScheduledTaskDispatchPayload,
} from 'happy-wire';

export interface ScheduledWorktreeResult {
    worktreePath: string;
    branchName: string;
    basePath: string;
}

export interface DooTaskProfileLike {
    serverUrl: string;
    token: string;
    /** Personal access token (`dtp_...`) required by DooTask >= 1.11.0 MCP plugin; falls back to `token` on older DooTask. */
    mcpToken?: string | null;
}

export type DooTaskTaskCheckResult =
    | { status: 'active' }
    | { status: 'completed' }
    | { status: 'token_expired' };

export type ScheduledTaskRunReportStatus =
    | 'running'
    | 'succeeded'
    | 'failed'
    | 'timed_out'
    | 'skipped_completed'
    | 'cancelled';

export interface ScheduledTaskExecutorDeps {
    opener: ScheduledTaskEnvelopeOpener;
    loadKey: () => Promise<Uint8Array>;
    spawnSession: (options: SpawnSessionOptions) => Promise<SpawnSessionResult>;
    stopSession: (sessionId: string) => boolean;
    reportRun: (opts: {
        runId: string;
        dispatchToken: string;
        status: ScheduledTaskRunReportStatus;
        sessionId?: string;
        errorCode?: string;
        sealedResult?: string;
        autoPause?: boolean;
    }) => Promise<void>;
    fetchDooTaskProfile: () => Promise<DooTaskProfileLike | null>;
    checkDooTaskTaskCompleted?: (profile: DooTaskProfileLike, taskId: number) => Promise<DooTaskTaskCheckResult>;
    createWorktree?: (basePath: string, title?: string) => Promise<ScheduledWorktreeResult> | ScheduledWorktreeResult;
    readSessionBinding?: (sessionId: string) => SessionBinding | null;
    readResumeSnapshot?: (sessionId: string) => HibernatedSessionSnapshot | null;
    findClaudeProjectId?: (nativeSessionId: string) => Promise<string | null>;
    findCodexSessionFile?: (nativeSessionId: string, codexHome?: string) => string | null;
    restoreCodexSession?: (nativeSessionId: string) => Promise<string | undefined>;
    bootstrapDir?: string;
}

interface ActiveScheduledRun {
    runId: string;
    taskId: string;
    dispatchToken: string;
    sessionId: string | null;
    timeoutMs: number;
    watchdogTimer: NodeJS.Timeout | null;
    onWatchdogTimeout: (() => void) | null;
    settled: boolean;
    cancelled: boolean;
}

export async function defaultCheckDooTaskTaskCompleted(
    profile: DooTaskProfileLike,
    taskId: number,
): Promise<DooTaskTaskCheckResult> {
    const baseUrl = profile.serverUrl.replace(/\/+$/, '');
    const res = await axios.get(`${baseUrl}/api/project/task/one`, {
        params: { task_id: taskId },
        headers: {
            'Content-Type': 'application/json',
            'dootask-token': profile.token,
        },
        timeout: 15_000,
    });
    const json = res.data as { ret?: number; msg?: string; data?: { complete_at?: string | null } };
    if (json?.ret === -1 || (typeof json?.msg === 'string' && /身份已失效|请登录后继续/.test(json.msg))) {
        return { status: 'token_expired' };
    }
    if (json?.ret === 1 && json.data?.complete_at) {
        return { status: 'completed' };
    }
    return { status: 'active' };
}

function pad2(n: number): string {
    return String(n).padStart(2, '0');
}

function slugifyBranchSegment(title?: string): string {
    if (!title) return 'task';
    const cleaned = title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 24)
        .replace(/-+$/g, '');
    return cleaned || 'task';
}

function gitBranchExists(basePath: string, branchName: string): boolean {
    try {
        execFileSync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`], {
            cwd: basePath,
            stdio: ['ignore', 'ignore', 'ignore'],
            timeout: 10_000,
        });
        return true;
    } catch {
        return false;
    }
}

/**
 * Creates an isolated Git worktree under `<basePath>/.dev/worktree/<branch>` for a scheduled run.
 * Throws a descriptive error if `basePath` is not a Git repository or worktree creation fails.
 */
export function createScheduledWorktree(
    basePath: string,
    title?: string,
    now: Date = new Date(),
    prefix: string = 'sched',
): ScheduledWorktreeResult {
    try {
        execFileSync('git', ['rev-parse', '--git-dir'], {
            cwd: basePath,
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 10_000,
        });
    } catch {
        throw new Error(`Directory is not a Git repository: ${basePath}`);
    }

    const slug = slugifyBranchSegment(title);
    const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}`;
    const baseName = `${prefix}-${slug}-${stamp}`;

    let branchName = baseName;
    let attempt = 1;
    while (
        attempt <= 4
        && (gitBranchExists(basePath, branchName) || existsSync(join(basePath, '.dev', 'worktree', branchName)))
    ) {
        attempt += 1;
        branchName = `${baseName}-${attempt}`;
    }
    if (gitBranchExists(basePath, branchName) || existsSync(join(basePath, '.dev', 'worktree', branchName))) {
        branchName = `${baseName}-${randomBytes(2).toString('hex')}`;
    }

    const relWorktreePath = `.dev/worktree/${branchName}`;
    const worktreePath = join(basePath, '.dev', 'worktree', branchName);
    mkdirSync(join(basePath, '.dev', 'worktree'), { recursive: true });

    try {
        execFileSync('git', ['worktree', 'add', '-b', branchName, relWorktreePath], {
            cwd: basePath,
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 30_000,
        });
    } catch (error) {
        const stderr = (error as { stderr?: Buffer | string })?.stderr?.toString?.()?.trim();
        throw new Error(stderr ? `Failed to create Git worktree: ${stderr}` : `Failed to create Git worktree at ${relWorktreePath}`);
    }

    return {
        worktreePath,
        branchName,
        basePath,
    };
}

export function createScheduledTaskExecutor(deps: ScheduledTaskExecutorDeps) {
    const activeRuns = new Map<string, ActiveScheduledRun>();
    const checkCompleted = deps.checkDooTaskTaskCompleted ?? defaultCheckDooTaskTaskCompleted;
    const createWorktree = deps.createWorktree ?? createScheduledWorktree;
    const getSessionBinding = deps.readSessionBinding ?? readSessionBinding;
    const getResumeSnapshot = deps.readResumeSnapshot ?? ((sessionId: string) => (
        readPersistentResumeSnapshot(sessionId) ?? readHibernatedSessionSnapshot(sessionId)
    ));
    const lookupClaudeProjectId = deps.findClaudeProjectId ?? findClaudeProjectId;
    const lookupCodexSessionFile = deps.findCodexSessionFile ?? findCodexSessionFile;
    const unarchiveCodexSession = deps.restoreCodexSession ?? restoreCodexSession;

    const resolveCodexRollout = async (
        nativeId: string,
        initialCodexHome?: string,
        logContext?: string,
    ): Promise<{ rollout: string | null; codexHome?: string }> => {
        let codexHome = initialCodexHome;
        if (existsSync(nativeId)) {
            return { rollout: nativeId, codexHome };
        }
        let rollout = lookupCodexSessionFile(nativeId, codexHome) ?? lookupCodexSessionFile(nativeId);
        if (!rollout) {
            try {
                const restoredHome = await unarchiveCodexSession(nativeId);
                if (restoredHome) {
                    codexHome = restoredHome;
                    rollout = lookupCodexSessionFile(nativeId, restoredHome) ?? lookupCodexSessionFile(nativeId);
                }
            } catch (error) {
                logger.debug(`[SCHEDULED TASK] restoreCodexSession failed (${logContext ?? nativeId}):`, error);
            }
        }
        return { rollout, codexHome };
    };

    const sealError = async (taskId: string, runId: string, errorMessage: string): Promise<string | undefined> => {
        try {
            const key = await deps.loadKey();
            return sealScheduledRunResult({ kind: 'scheduled-run-result', taskId, runId, errorMessage }, key);
        } catch {
            return undefined;
        }
    };

    const resetWatchdog = (active: ActiveScheduledRun) => {
        if (active.settled || !active.onWatchdogTimeout || active.timeoutMs <= 0) return;
        if (active.watchdogTimer) {
            clearTimeout(active.watchdogTimer);
        }
        active.watchdogTimer = setTimeout(() => {
            active.onWatchdogTimeout?.();
        }, active.timeoutMs);
        active.watchdogTimer.unref();
    };

    const cleanupRun = (runId: string) => {
        const active = activeRuns.get(runId);
        if (!active) return;
        if (active.watchdogTimer) {
            clearTimeout(active.watchdogTimer);
            active.watchdogTimer = null;
        }
        active.onWatchdogTimeout = null;
        active.settled = true;
        activeRuns.delete(runId);
    };

    const dispatch = async (payload: ScheduledTaskDispatchPayload): Promise<{ accepted: boolean; duplicate?: boolean }> => {
        const existing = activeRuns.get(payload.runId);
        if (existing) {
            if (existing.dispatchToken !== payload.dispatchToken) {
                throw new Error(`Scheduled run ${payload.runId} already active with a different dispatchToken`);
            }
            return { accepted: true, duplicate: true };
        }

        // Open and verify envelope synchronously/first before spawning anything
        const envelope = await deps.opener.open(payload);

        if (envelope.taskType !== 'agent') {
            const sealedResult = await sealError(envelope.taskId, payload.runId, `Unsupported taskType: ${envelope.taskType}`);
            await deps.reportRun({
                runId: payload.runId,
                dispatchToken: payload.dispatchToken,
                status: 'failed',
                errorCode: 'UNSUPPORTED_TASK_TYPE',
                sealedResult,
            });
            return { accepted: true };
        }

        const runRecord: ActiveScheduledRun = {
            runId: payload.runId,
            taskId: envelope.taskId,
            dispatchToken: payload.dispatchToken,
            sessionId: null,
            timeoutMs: 0,
            watchdogTimer: null,
            onWatchdogTimeout: null,
            settled: false,
            cancelled: false,
        };
        activeRuns.set(payload.runId, runRecord);

        // Execute asynchronously after accepting the RPC so the server scheduler is not blocked by spawn latency
        void (async () => {
            let bootstrapPath: string | null = null;
            try {
                // Dynamic DooTask profile & pre-run completion check
                let mcpServers: SpawnSessionOptions['mcpServers'];
                const needsDooTask = Boolean(
                    envelope.dootaskActions?.enableMcp
                    || envelope.externalContext?.source === 'dootask',
                );
                if (needsDooTask) {
                    const dtProfile = await deps.fetchDooTaskProfile();
                    if (!dtProfile) {
                        const sealedResult = await sealError(
                            envelope.taskId,
                            payload.runId,
                            'DooTask is not connected on this account; reconnect DooTask in Settings.',
                        );
                        await deps.reportRun({
                            runId: payload.runId,
                            dispatchToken: payload.dispatchToken,
                            status: 'failed',
                            errorCode: 'DOOTASK_NOT_CONNECTED',
                            sealedResult,
                        });
                        cleanupRun(payload.runId);
                        return;
                    }

                    if (
                        envelope.dootaskActions?.autoPauseWhenCompleted
                        && envelope.externalContext?.source === 'dootask'
                        && envelope.externalContext.resourceType === 'task'
                    ) {
                        const dtTaskId = Number(envelope.externalContext.resourceId);
                        if (Number.isFinite(dtTaskId) && dtTaskId > 0) {
                            const check = await checkCompleted(dtProfile, dtTaskId);
                            if (check.status === 'token_expired') {
                                const sealedResult = await sealError(
                                    envelope.taskId,
                                    payload.runId,
                                    'DooTask token expired; reconnect DooTask in Settings.',
                                );
                                await deps.reportRun({
                                    runId: payload.runId,
                                    dispatchToken: payload.dispatchToken,
                                    status: 'failed',
                                    errorCode: 'DOOTASK_TOKEN_EXPIRED',
                                    sealedResult,
                                });
                                cleanupRun(payload.runId);
                                return;
                            }
                            if (check.status === 'completed') {
                                await deps.reportRun({
                                    runId: payload.runId,
                                    dispatchToken: payload.dispatchToken,
                                    status: 'skipped_completed',
                                    errorCode: 'TASK_ALREADY_COMPLETED',
                                    autoPause: true,
                                });
                                cleanupRun(payload.runId);
                                return;
                            }
                        }
                    }

                    if (envelope.dootaskActions?.enableMcp !== false) {
                        const mcpAuthToken = dtProfile.mcpToken || dtProfile.token;
                        mcpServers = [{
                            name: 'dootask',
                            url: `${dtProfile.serverUrl.replace(/\/+$/, '')}/apps/mcp_server/mcp`,
                            headers: { Authorization: `Bearer ${mcpAuthToken}` },
                        }];
                    }
                }

                // Resolve reuse-session revival target (when server fell back to daemon because the prior session is offline/archived).
                // Prefer reviving the exact same sessionId in place for all agents using the durable local resume snapshot;
                // only fall back to spawning a new session with an explicit context-reset notice when prior context is unavailable.
                let targetDirectory = envelope.directory;
                let resumeSessionId: string | undefined;
                let reusedDirectory = false;
                let inPlaceSnapshot: HibernatedSessionSnapshot | null = null;
                let resolvedCodexHome: string | undefined;
                let contextResetNotice: string | undefined;

                if (payload.reuseSessionId) {
                    let snapshot: HibernatedSessionSnapshot | null = null;
                    try {
                        snapshot = getResumeSnapshot(payload.reuseSessionId);
                    } catch (error) {
                        logger.debug(`[SCHEDULED TASK] Failed to read resume snapshot for ${payload.reuseSessionId}:`, error);
                    }

                    if (snapshot) {
                        if (snapshot.agent !== envelope.agent) {
                            contextResetNotice = '定时任务的 Agent 类型已变更，原会话上下文无法复用，已新建会话执行本次定时任务。';
                        } else if (!existsSync(snapshot.cwd)) {
                            contextResetNotice = '原会话工作目录已不存在，原上下文无法复用，已新建会话执行本次定时任务。';
                        } else if (!snapshot.nativeSessionId) {
                            contextResetNotice = '原会话尚无可用上下文记录，已新建会话执行本次定时任务。';
                        } else {
                            let resolvedNativeId: string | undefined = snapshot.nativeSessionId;
                            if (snapshot.agent === 'claude') {
                                const projectId = await lookupClaudeProjectId(snapshot.nativeSessionId).catch(() => null);
                                if (!projectId) {
                                    resolvedNativeId = undefined;
                                    contextResetNotice = '原 Claude 会话历史文件已不存在，原上下文无法复用，已新建会话执行本次定时任务。';
                                }
                            } else if (snapshot.agent === 'codex') {
                                const resolved = await resolveCodexRollout(
                                    snapshot.nativeSessionId,
                                    snapshot.extraEnv?.CODEX_HOME,
                                    payload.reuseSessionId,
                                );
                                resolvedCodexHome = resolved.codexHome;
                                if (resolved.rollout) {
                                    resolvedNativeId = resolved.rollout;
                                } else {
                                    resolvedNativeId = undefined;
                                    contextResetNotice = '原 Codex 会话历史文件已不存在，原上下文无法复用，已新建会话执行本次定时任务。';
                                }
                            }

                            if (resolvedNativeId) {
                                inPlaceSnapshot = snapshot;
                                targetDirectory = snapshot.cwd;
                                resumeSessionId = resolvedNativeId;
                                reusedDirectory = true;
                            }
                        }
                    } else {
                        // Legacy fallback for older Codex sessions recorded only in `session-bindings` before persistent resume snapshots existed.
                        let legacyMatched = false;
                        try {
                            const binding = getSessionBinding(payload.reuseSessionId);
                            if (binding && binding.provider === envelope.agent) {
                                const nativeId = pickLatestNativeSessionId(binding);
                                if (nativeId) {
                                    if (binding.provider === 'codex') {
                                        const resolved = await resolveCodexRollout(
                                            nativeId,
                                            binding.codexHome,
                                            `legacy:${payload.reuseSessionId}`,
                                        );
                                        resolvedCodexHome = resolved.codexHome;
                                        if (resolved.rollout) {
                                            resumeSessionId = resolved.rollout;
                                            legacyMatched = true;
                                        }
                                    } else {
                                        resumeSessionId = nativeId;
                                        legacyMatched = true;
                                    }
                                }
                                if (binding.cwd && existsSync(binding.cwd)) {
                                    targetDirectory = binding.cwd;
                                    reusedDirectory = true;
                                }
                            }
                        } catch (error) {
                            logger.debug(`[SCHEDULED TASK] Failed to read session binding for ${payload.reuseSessionId}:`, error);
                        }

                        if (!legacyMatched) {
                            contextResetNotice = '原会话本地上下文记录不可用，已新建会话执行本次定时任务。';
                        }
                    }
                }

                // Auto-create an isolated Git worktree when requested (and not resuming an existing session's cwd)
                let worktreeBasePath: string | undefined;
                let worktreeBranchName: string | undefined;
                if (!reusedDirectory && envelope.useWorktree) {
                    try {
                        const wt = await createWorktree(targetDirectory, envelope.title);
                        targetDirectory = wt.worktreePath;
                        worktreeBasePath = wt.basePath;
                        worktreeBranchName = wt.branchName;
                    } catch (error) {
                        const errMsg = error instanceof Error ? error.message : String(error);
                        const sealedResult = await sealError(envelope.taskId, payload.runId, errMsg);
                        await deps.reportRun({
                            runId: payload.runId,
                            dispatchToken: payload.dispatchToken,
                            status: 'failed',
                            errorCode: 'WORKTREE_FAILED',
                            sealedResult,
                        });
                        cleanupRun(payload.runId);
                        return;
                    }
                }

                const effectivePrompt = buildScheduledEffectivePrompt(envelope);
                bootstrapPath = writeScheduledTaskBootstrap({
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
                    ...(inPlaceSnapshot ? { revivedInPlace: true } : {}),
                    ...(contextResetNotice ? { contextResetNotice } : {}),
                }, deps.bootstrapDir);

                const spawnEnv: Record<string, string> = inPlaceSnapshot
                    ? buildWakeEnvironmentVariables(inPlaceSnapshot, {
                        codexHome: resolvedCodexHome,
                        permissionMode: envelope.permissionMode,
                        modelMode: envelope.modelMode,
                        extra: {
                            [HAPPY_SCHEDULED_TASK_BOOTSTRAP_ENV]: bootstrapPath,
                        },
                    })
                    : {
                        ...(resolvedCodexHome ? { CODEX_HOME: resolvedCodexHome } : {}),
                        [HAPPY_SCHEDULED_TASK_BOOTSTRAP_ENV]: bootstrapPath,
                    };

                const spawnResult = await deps.spawnSession({
                    directory: targetDirectory,
                    approvedNewDirectoryCreation: false,
                    agent: inPlaceSnapshot ? inPlaceSnapshot.agent : envelope.agent,
                    qoderBuild: inPlaceSnapshot?.qoderBuild ?? envelope.qoderBuild,
                    ...(inPlaceSnapshot ? {} : { sessionTitle: envelope.title || undefined }),
                    ...(inPlaceSnapshot?.appendSystemPrompt ? { appendSystemPrompt: inPlaceSnapshot.appendSystemPrompt } : {}),
                    ...(resumeSessionId ? { resumeSessionId, skipForkSession: true } : {}),
                    ...(worktreeBasePath ? { worktreeBasePath, worktreeBranchName } : {}),
                    mcpServers,
                    environmentVariables: spawnEnv,
                });

                if (spawnResult.type === 'success' && inPlaceSnapshot && payload.reuseSessionId) {
                    deleteHibernatedSessionSnapshot(payload.reuseSessionId);
                }

                if (spawnResult.type !== 'success') {
                    const errMsg = spawnResult.type === 'error'
                        ? spawnResult.errorMessage
                        : `Directory does not exist: ${spawnResult.directory}`;
                    if (bootstrapPath) {
                        try { unlinkSync(bootstrapPath); } catch { /* ignore */ }
                    }
                    const sealedResult = await sealError(envelope.taskId, payload.runId, errMsg);
                    await deps.reportRun({
                        runId: payload.runId,
                        dispatchToken: payload.dispatchToken,
                        status: 'failed',
                        errorCode: 'SPAWN_FAILED',
                        sealedResult,
                    });
                    cleanupRun(payload.runId);
                    return;
                }

                if (runRecord.cancelled) {
                    // Cancelled while spawning
                    deps.stopSession(spawnResult.sessionId);
                    return;
                }
                if (runRecord.settled) {
                    // Already completed before the watchdog was armed
                    return;
                }

                runRecord.sessionId = spawnResult.sessionId;
                await deps.reportRun({
                    runId: payload.runId,
                    dispatchToken: payload.dispatchToken,
                    status: 'running',
                    sessionId: spawnResult.sessionId,
                });

                if (runRecord.cancelled) {
                    deps.stopSession(spawnResult.sessionId);
                    return;
                }
                if (runRecord.settled) {
                    return;
                }

                // Local inactivity watchdog matching the sealed timeoutSec (refreshed on new session messages)
                const effectiveTimeoutMs = Math.min(envelope.timeoutSec, payload.timeoutSec) * 1000;
                runRecord.timeoutMs = effectiveTimeoutMs;
                runRecord.onWatchdogTimeout = () => {
                    if (runRecord.settled) return;
                    const timedOutSessionId = runRecord.sessionId;
                    cleanupRun(payload.runId);
                    if (timedOutSessionId) {
                        deps.stopSession(timedOutSessionId);
                    }
                    void (async () => {
                        const sealedResult = await sealError(
                            envelope.taskId,
                            payload.runId,
                            `Scheduled task timed out after ${Math.round(effectiveTimeoutMs / 1000)}s of inactivity`,
                        );
                        await deps.reportRun({
                            runId: payload.runId,
                            dispatchToken: payload.dispatchToken,
                            status: 'timed_out',
                            sessionId: timedOutSessionId ?? undefined,
                            errorCode: 'TIMEOUT',
                            sealedResult,
                        }).catch((err) => {
                            logger.debug(`[SCHEDULED TASK] Failed to report timeout for ${payload.runId}`, err);
                        });
                    })();
                };
                resetWatchdog(runRecord);
            } catch (error) {
                if (bootstrapPath) {
                    try { unlinkSync(bootstrapPath); } catch { /* ignore */ }
                }
                const message = error instanceof Error ? error.message : String(error);
                logger.debug(`[SCHEDULED TASK] Execution failed for run ${payload.runId}:`, error);
                const sealedResult = await sealError(envelope.taskId, payload.runId, message);
                await deps.reportRun({
                    runId: payload.runId,
                    dispatchToken: payload.dispatchToken,
                    status: 'failed',
                    errorCode: 'EXECUTOR_ERROR',
                    sealedResult,
                }).catch(() => {});
                cleanupRun(payload.runId);
            }
        })();

        return { accepted: true };
    };

    const cancel = async (payload: ScheduledTaskCancelPayload): Promise<{ accepted: boolean; notFound?: boolean }> => {
        const active = activeRuns.get(payload.runId);
        if (!active) {
            return { accepted: true, notFound: true };
        }
        if (active.dispatchToken !== payload.dispatchToken) {
            throw new Error(`Invalid dispatchToken for scheduled run ${payload.runId}`);
        }
        active.cancelled = true;
        const sessionId = active.sessionId;
        cleanupRun(payload.runId);
        if (sessionId) {
            deps.stopSession(sessionId);
        }
        return { accepted: true };
    };

    const touchRun = (runId: string, dispatchToken: string): boolean => {
        const active = activeRuns.get(runId);
        if (!active || active.settled) {
            return false;
        }
        if (active.dispatchToken !== dispatchToken) {
            logger.debug(`[SCHEDULED TASK] Ignoring touchRun for run ${runId}: dispatchToken mismatch`);
            return false;
        }
        resetWatchdog(active);
        return true;
    };

    const markSettled = (runId: string, dispatchToken: string): boolean => {
        const active = activeRuns.get(runId);
        if (!active) {
            return false;
        }
        if (active.dispatchToken !== dispatchToken) {
            logger.debug(`[SCHEDULED TASK] Ignoring markSettled for run ${runId}: dispatchToken mismatch`);
            return false;
        }
        logger.debug(`[SCHEDULED TASK] Run ${runId} settled; clearing watchdog timer`);
        cleanupRun(runId);
        return true;
    };

    const onSessionExited = (sessionId: string): void => {
        for (const active of [...activeRuns.values()]) {
            if (active.sessionId === sessionId) {
                logger.debug(`[SCHEDULED TASK] Session ${sessionId} exited; clearing watchdog timer for run ${active.runId}`);
                cleanupRun(active.runId);
            }
        }
    };

    const stopAll = () => {
        for (const runId of [...activeRuns.keys()]) {
            cleanupRun(runId);
        }
    };

    return { dispatch, cancel, touchRun, markSettled, onSessionExited, stopAll };
}
