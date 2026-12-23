import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createScheduledTaskExecutor, createScheduledWorktree } from './scheduledTaskExecutor';
import { createScheduledTaskEnvelopeOpener, sealManualTrigger, sealScheduledTask } from '@/scheduledTasks/seal';
import { readScheduledTaskBootstrap, resetScheduledTaskBootstrapCacheForTests, HAPPY_SCHEDULED_TASK_BOOTSTRAP_ENV } from '@/scheduledTasks/bootstrap';
import { WAKE_ENCRYPTION_KEY_ENV, WAKE_IN_PLACE_ENV, WAKE_SESSION_TAG_ENV } from '@/daemon/hibernatedSessions';
import type { ScheduledTaskDispatchPayload, ScheduledTaskEnvelope } from 'happy-wire';

describe('scheduledTaskExecutor', () => {
    let tempDir: string;
    let key: Uint8Array;

    beforeEach(() => {
        tempDir = mkdtempSync(join(tmpdir(), 'happy-sched-exec-'));
        key = randomBytes(32);
        resetScheduledTaskBootstrapCacheForTests();
        delete process.env[HAPPY_SCHEDULED_TASK_BOOTSTRAP_ENV];
    });

    afterEach(() => {
        rmSync(tempDir, { recursive: true, force: true });
        resetScheduledTaskBootstrapCacheForTests();
        delete process.env[HAPPY_SCHEDULED_TASK_BOOTSTRAP_ENV];
    });

    function makeDispatch(envelope: ScheduledTaskEnvelope): ScheduledTaskDispatchPayload {
        const nowMs = Date.now();
        return {
            runId: `run_${Math.random().toString(36).slice(2, 8)}`,
            taskId: envelope.taskId,
            dispatchToken: 'tok_exec',
            triggerType: 'manual',
            scheduledFor: new Date(nowMs).toISOString(),
            sealedPayload: sealScheduledTask(envelope, key),
            manualTriggerSeal: sealManualTrigger({
                kind: 'scheduled-task-manual',
                sealId: `seal_${Math.random().toString(36).slice(2, 8)}`,
                taskId: envelope.taskId,
                machineId: envelope.machineId,
                createdAt: nowMs,
            }, key),
            timeoutSec: envelope.timeoutSec,
        };
    }

    function baseEnvelope(overrides: Partial<ScheduledTaskEnvelope> = {}): ScheduledTaskEnvelope {
        return {
            kind: 'scheduled-task',
            version: 1,
            taskId: 'task_dt',
            machineId: 'machine_1',
            schedule: { kind: 'daily', hour: 9, minute: 0 },
            timezone: 'Asia/Shanghai',
            offlinePolicy: 'skip',
            offlineGraceSec: 3600,
            title: 'Daily DooTask check',
            taskType: 'agent',
            prompt: 'Check error logs',
            directory: '/repo',
            useWorktree: false,
            agent: 'claude',
            permissionMode: 'auto',
            sessionMode: 'new',
            timeoutSec: 1800,
            ...overrides,
        };
    }

    it('dynamically injects DooTask MCP and writes bootstrap file on spawn', async () => {
        let capturedBootstrapPath: string | undefined;
        const spawnSession = vi.fn(async (opts: any) => {
            capturedBootstrapPath = opts.environmentVariables?.[HAPPY_SCHEDULED_TASK_BOOTSTRAP_ENV];
            return { type: 'success' as const, sessionId: 'sess_spawned_1' };
        });
        const reportRun = vi.fn(async () => {});
        const stopSession = vi.fn(() => true);

        const executor = createScheduledTaskExecutor({
            opener: createScheduledTaskEnvelopeOpener({
                loadKey: async () => key,
                machineId: 'machine_1',
                seenFile: join(tempDir, 'seen.json'),
            }),
            loadKey: async () => key,
            spawnSession,
            stopSession,
            reportRun,
            fetchDooTaskProfile: async () => ({ serverUrl: 'https://dt.internal.local/', token: 'live_token_123' }),
            checkDooTaskTaskCompleted: async () => ({ status: 'active' }),
            bootstrapDir: join(tempDir, 'boot'),
        });

        const envelope = baseEnvelope({
            externalContext: {
                source: 'dootask',
                sourceUrl: 'https://dt.internal.local',
                resourceType: 'task',
                resourceId: '1042',
                title: 'Daily log patrol',
            },
            dootaskActions: {
                enableMcp: true,
                postSummaryToChat: true,
                autoPauseWhenCompleted: true,
            },
        });

        const payload = makeDispatch(envelope);
        const res = await executor.dispatch(payload);
        expect(res).toEqual({ accepted: true });

        await vi.waitFor(() => {
            expect(reportRun).toHaveBeenCalledWith(expect.objectContaining({
                runId: payload.runId,
                status: 'running',
                sessionId: 'sess_spawned_1',
            }));
        });

        expect(spawnSession).toHaveBeenCalledWith(expect.objectContaining({
            directory: '/repo',
            agent: 'claude',
            mcpServers: [{
                name: 'dootask',
                url: 'https://dt.internal.local/apps/mcp_server/mcp',
                headers: { Authorization: 'Bearer live_token_123' },
            }],
        }));

        expect(capturedBootstrapPath).toBeTruthy();
        process.env[HAPPY_SCHEDULED_TASK_BOOTSTRAP_ENV] = capturedBootstrapPath;
        const bootstrap = readScheduledTaskBootstrap();
        expect(bootstrap?.taskId).toBe('task_dt');
        expect(bootstrap?.prompt).toContain('任务 #1042');
        expect(bootstrap?.externalContext?.resourceId).toBe('1042');
        executor.stopAll();
    });

    it('prefers DooTask personal access token (mcpToken) over login token for MCP auth header', async () => {
        const spawnSession = vi.fn(async () => ({ type: 'success' as const, sessionId: 'sess_dtp' }));
        const reportRun = vi.fn(async () => {});
        const stopSession = vi.fn(() => true);

        const executor = createScheduledTaskExecutor({
            opener: createScheduledTaskEnvelopeOpener({
                loadKey: async () => key,
                machineId: 'machine_1',
                seenFile: join(tempDir, 'seen-dtp.json'),
            }),
            loadKey: async () => key,
            spawnSession,
            stopSession,
            reportRun,
            fetchDooTaskProfile: async () => ({
                serverUrl: 'https://dt.internal.local/',
                token: 'login_token_old',
                mcpToken: 'dtp_personal_token_999',
            }),
            checkDooTaskTaskCompleted: async () => ({ status: 'active' }),
            bootstrapDir: join(tempDir, 'boot-dtp'),
        });

        const envelope = baseEnvelope({
            dootaskActions: {
                enableMcp: true,
                postSummaryToChat: false,
                autoPauseWhenCompleted: false,
            },
        });

        const payload = makeDispatch(envelope);
        await executor.dispatch(payload);

        await vi.waitFor(() => {
            expect(spawnSession).toHaveBeenCalledWith(expect.objectContaining({
                mcpServers: [{
                    name: 'dootask',
                    url: 'https://dt.internal.local/apps/mcp_server/mcp',
                    headers: { Authorization: 'Bearer dtp_personal_token_999' },
                }],
            }));
        });
        executor.stopAll();
    });

    it('skips and auto-pauses when linked DooTask task is already completed', async () => {
        const spawnSession = vi.fn();
        const reportRun = vi.fn(async () => {});

        const executor = createScheduledTaskExecutor({
            opener: createScheduledTaskEnvelopeOpener({
                loadKey: async () => key,
                machineId: 'machine_1',
                seenFile: join(tempDir, 'seen.json'),
            }),
            loadKey: async () => key,
            spawnSession,
            stopSession: vi.fn(() => true),
            reportRun,
            fetchDooTaskProfile: async () => ({ serverUrl: 'https://dt.local', token: 'tok' }),
            checkDooTaskTaskCompleted: async () => ({ status: 'completed' }),
            bootstrapDir: join(tempDir, 'boot'),
        });

        const payload = makeDispatch(baseEnvelope({
            externalContext: {
                source: 'dootask',
                resourceType: 'task',
                resourceId: '1042',
                title: 'Done task',
            },
            dootaskActions: {
                enableMcp: true,
                autoPauseWhenCompleted: true,
            },
        }));

        await executor.dispatch(payload);

        await vi.waitFor(() => {
            expect(reportRun).toHaveBeenCalledWith(expect.objectContaining({
                runId: payload.runId,
                status: 'skipped_completed',
                errorCode: 'TASK_ALREADY_COMPLETED',
                autoPause: true,
            }));
        });
        expect(spawnSession).not.toHaveBeenCalled();
        executor.stopAll();
    });

    it('reports DOOTASK_TOKEN_EXPIRED when DooTask returns expired token', async () => {
        const spawnSession = vi.fn();
        const reportRun = vi.fn(async () => {});

        const executor = createScheduledTaskExecutor({
            opener: createScheduledTaskEnvelopeOpener({
                loadKey: async () => key,
                machineId: 'machine_1',
                seenFile: join(tempDir, 'seen.json'),
            }),
            loadKey: async () => key,
            spawnSession,
            stopSession: vi.fn(() => true),
            reportRun,
            fetchDooTaskProfile: async () => ({ serverUrl: 'https://dt.local', token: 'stale_tok' }),
            checkDooTaskTaskCompleted: async () => ({ status: 'token_expired' }),
            bootstrapDir: join(tempDir, 'boot'),
        });

        const payload = makeDispatch(baseEnvelope({
            externalContext: {
                source: 'dootask',
                resourceType: 'task',
                resourceId: '1042',
                title: 'Patrol',
            },
            dootaskActions: {
                enableMcp: true,
                autoPauseWhenCompleted: true,
            },
        }));

        await executor.dispatch(payload);

        await vi.waitFor(() => {
            expect(reportRun).toHaveBeenCalledWith(expect.objectContaining({
                runId: payload.runId,
                status: 'failed',
                errorCode: 'DOOTASK_TOKEN_EXPIRED',
            }));
        });
        expect(spawnSession).not.toHaveBeenCalled();
        executor.stopAll();
    });

    it('creates an isolated Git worktree and passes worktree metadata to spawnSession when useWorktree=true', async () => {
        const spawnSession = vi.fn(async () => ({ type: 'success' as const, sessionId: 'sess_wt' }));
        const reportRun = vi.fn(async () => {});
        const createWorktree = vi.fn(async (basePath: string) => ({
            basePath,
            branchName: 'sched-nightly-20261201-0900',
            worktreePath: join(basePath, '.dev/worktree/sched-nightly-20261201-0900'),
        }));

        const executor = createScheduledTaskExecutor({
            opener: createScheduledTaskEnvelopeOpener({
                loadKey: async () => key,
                machineId: 'machine_1',
                seenFile: join(tempDir, 'seen.json'),
            }),
            loadKey: async () => key,
            spawnSession,
            stopSession: vi.fn(() => true),
            reportRun,
            fetchDooTaskProfile: async () => null,
            createWorktree,
            bootstrapDir: join(tempDir, 'boot'),
        });

        const payload = makeDispatch(baseEnvelope({
            title: 'Nightly Refactor',
            useWorktree: true,
        }));

        await executor.dispatch(payload);

        await vi.waitFor(() => {
            expect(spawnSession).toHaveBeenCalledWith(expect.objectContaining({
                directory: join('/repo', '.dev/worktree/sched-nightly-20261201-0900'),
                worktreeBasePath: '/repo',
                worktreeBranchName: 'sched-nightly-20261201-0900',
            }));
        });
        expect(createWorktree).toHaveBeenCalledWith('/repo', 'Nightly Refactor');
        executor.stopAll();
    });

    it('reports WORKTREE_FAILED and does not spawn when worktree creation fails', async () => {
        const spawnSession = vi.fn();
        const reportRun = vi.fn(async () => {});

        const executor = createScheduledTaskExecutor({
            opener: createScheduledTaskEnvelopeOpener({
                loadKey: async () => key,
                machineId: 'machine_1',
                seenFile: join(tempDir, 'seen.json'),
            }),
            loadKey: async () => key,
            spawnSession,
            stopSession: vi.fn(() => true),
            reportRun,
            fetchDooTaskProfile: async () => null,
            createWorktree: async () => {
                throw new Error('Directory is not a Git repository: /tmp/project');
            },
            bootstrapDir: join(tempDir, 'boot'),
        });

        const payload = makeDispatch(baseEnvelope({ useWorktree: true }));
        await executor.dispatch(payload);

        await vi.waitFor(() => {
            expect(reportRun).toHaveBeenCalledWith(expect.objectContaining({
                runId: payload.runId,
                status: 'failed',
                errorCode: 'WORKTREE_FAILED',
            }));
        });
        expect(spawnSession).not.toHaveBeenCalled();
        executor.stopAll();
    });

    it('resumes prior session via sessionBinding without creating a duplicate worktree when reuseSessionId is set', async () => {
        const reusedCwd = join(tempDir, 'reused-wt');
        mkdirSync(reusedCwd, { recursive: true });

        const spawnSession = vi.fn(async () => ({ type: 'success' as const, sessionId: 'sess_resumed' }));
        const reportRun = vi.fn(async () => {});
        const createWorktree = vi.fn();

        const executor = createScheduledTaskExecutor({
            opener: createScheduledTaskEnvelopeOpener({
                loadKey: async () => key,
                machineId: 'machine_1',
                seenFile: join(tempDir, 'seen.json'),
            }),
            loadKey: async () => key,
            spawnSession,
            stopSession: vi.fn(() => true),
            reportRun,
            fetchDooTaskProfile: async () => null,
            createWorktree,
            readSessionBinding: (sid) => sid === 'sess_prev'
                ? {
                    sessionId: 'sess_prev',
                    provider: 'claude',
                    cwd: reusedCwd,
                    pid: 999999,
                    identity: 'boot:1 S',
                    nativeSessionIds: ['native_1', 'native_empty'],
                    emptyNativeSessionIds: ['native_empty'],
                    processes: [],
                }
                : null,
            bootstrapDir: join(tempDir, 'boot'),
        });

        const payload: ScheduledTaskDispatchPayload = {
            ...makeDispatch(baseEnvelope({ sessionMode: 'reuse', useWorktree: true })),
            reuseSessionId: 'sess_prev',
        };

        await executor.dispatch(payload);

        await vi.waitFor(() => {
            expect(spawnSession).toHaveBeenCalledWith(expect.objectContaining({
                directory: reusedCwd,
                resumeSessionId: 'native_1',
                skipForkSession: true,
            }));
        });
        expect(createWorktree).not.toHaveBeenCalled();
        executor.stopAll();
    });

    it('createScheduledWorktree creates a real git worktree branch and handles branch collisions', () => {
        const repoDir = join(tempDir, 'repo');
        mkdirSync(repoDir, { recursive: true });
        execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
        execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
        execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
        writeFileSync(join(repoDir, 'README.md'), 'hello\n');
        execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
        execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

        const fixedNow = new Date(2026, 11, 1, 9, 30);
        const first = createScheduledWorktree(repoDir, 'Daily Check', fixedNow);
        expect(first.branchName).toBe('sched-daily-check-20261201-0930');
        expect(existsSync(first.worktreePath)).toBe(true);

        const second = createScheduledWorktree(repoDir, 'Daily Check', fixedNow);
        expect(second.branchName).toBe('sched-daily-check-20261201-0930-2');
        expect(existsSync(second.worktreePath)).toBe(true);
    });

    it('clears the watchdog timer on markSettled so completed sessions are not killed at timeoutSec', async () => {
        vi.useFakeTimers();
        try {
            const spawnSession = vi.fn(async () => ({ type: 'success' as const, sessionId: 'sess_ok' }));
            const reportRun = vi.fn(async () => {});
            const stopSession = vi.fn(() => true);

            const executor = createScheduledTaskExecutor({
                opener: createScheduledTaskEnvelopeOpener({
                    loadKey: async () => key,
                    machineId: 'machine_1',
                    seenFile: join(tempDir, 'seen.json'),
                }),
                loadKey: async () => key,
                spawnSession,
                stopSession,
                reportRun,
                fetchDooTaskProfile: async () => null,
                bootstrapDir: join(tempDir, 'boot'),
            });

            const payload = makeDispatch(baseEnvelope({ timeoutSec: 60 }));
            await executor.dispatch(payload);

            await vi.waitFor(() => {
                expect(reportRun).toHaveBeenCalledWith(expect.objectContaining({
                    runId: payload.runId,
                    status: 'running',
                    sessionId: 'sess_ok',
                }));
            });

            // Wrong dispatchToken must not disarm the watchdog
            expect(executor.markSettled(payload.runId, 'wrong_token')).toBe(false);
            // Matching token disarms the watchdog
            expect(executor.markSettled(payload.runId, payload.dispatchToken)).toBe(true);
            // Idempotent after already cleared
            expect(executor.markSettled(payload.runId, payload.dispatchToken)).toBe(false);

            await vi.advanceTimersByTimeAsync(120_000);
            expect(stopSession).not.toHaveBeenCalled();
            expect(reportRun).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'timed_out' }));
            executor.stopAll();
        } finally {
            vi.useRealTimers();
        }
    });

    it('still stops session and reports timed_out when run does not settle before timeoutSec', async () => {
        vi.useFakeTimers();
        try {
            const spawnSession = vi.fn(async () => ({ type: 'success' as const, sessionId: 'sess_hung' }));
            const reportRun = vi.fn(async () => {});
            const stopSession = vi.fn(() => true);

            const executor = createScheduledTaskExecutor({
                opener: createScheduledTaskEnvelopeOpener({
                    loadKey: async () => key,
                    machineId: 'machine_1',
                    seenFile: join(tempDir, 'seen.json'),
                }),
                loadKey: async () => key,
                spawnSession,
                stopSession,
                reportRun,
                fetchDooTaskProfile: async () => null,
                bootstrapDir: join(tempDir, 'boot'),
            });

            const payload = makeDispatch(baseEnvelope({ timeoutSec: 60 }));
            await executor.dispatch(payload);

            await vi.waitFor(() => {
                expect(reportRun).toHaveBeenCalledWith(expect.objectContaining({
                    runId: payload.runId,
                    status: 'running',
                }));
            });

            await vi.advanceTimersByTimeAsync(60_000);

            expect(stopSession).toHaveBeenCalledWith('sess_hung');
            await vi.waitFor(() => {
                expect(reportRun).toHaveBeenCalledWith(expect.objectContaining({
                    runId: payload.runId,
                    status: 'timed_out',
                    sessionId: 'sess_hung',
                    errorCode: 'TIMEOUT',
                }));
            });
            executor.stopAll();
        } finally {
            vi.useRealTimers();
        }
    });

    it('does not kill a session settled before watchdog is armed, while cancel still stops it', async () => {
        let resolveSpawn!: (value: { type: 'success'; sessionId: string }) => void;
        const spawnSession = vi.fn(() => new Promise<{ type: 'success'; sessionId: string }>((resolve) => {
            resolveSpawn = resolve;
        }));
        const reportRun = vi.fn(async () => {});
        const stopSession = vi.fn(() => true);

        const executor = createScheduledTaskExecutor({
            opener: createScheduledTaskEnvelopeOpener({
                loadKey: async () => key,
                machineId: 'machine_1',
                seenFile: join(tempDir, 'seen.json'),
            }),
            loadKey: async () => key,
            spawnSession,
            stopSession,
            reportRun,
            fetchDooTaskProfile: async () => null,
            bootstrapDir: join(tempDir, 'boot'),
        });

        const settledPayload = makeDispatch(baseEnvelope({ timeoutSec: 60 }));
        await executor.dispatch(settledPayload);
        await vi.waitFor(() => expect(spawnSession).toHaveBeenCalledTimes(1));

        expect(executor.markSettled(settledPayload.runId, settledPayload.dispatchToken)).toBe(true);
        resolveSpawn({ type: 'success', sessionId: 'sess_fast' });
        await new Promise((r) => setTimeout(r, 20));
        expect(stopSession).not.toHaveBeenCalled();

        // Now verify cancel during spawn DOES stop the spawned session
        const cancelPayload = makeDispatch(baseEnvelope({ timeoutSec: 60 }));
        await executor.dispatch(cancelPayload);
        await vi.waitFor(() => expect(spawnSession).toHaveBeenCalledTimes(2));

        await executor.cancel({
            runId: cancelPayload.runId,
            taskId: cancelPayload.taskId,
            dispatchToken: cancelPayload.dispatchToken,
        });
        resolveSpawn({ type: 'success', sessionId: 'sess_cancelled' });
        await vi.waitFor(() => {
            expect(stopSession).toHaveBeenCalledWith('sess_cancelled');
        });
        executor.stopAll();
    });

    it('clears the watchdog timer when the tracked session exits early', async () => {
        vi.useFakeTimers();
        try {
            const spawnSession = vi.fn(async () => ({ type: 'success' as const, sessionId: 'sess_exited' }));
            const reportRun = vi.fn(async () => {});
            const stopSession = vi.fn(() => true);

            const executor = createScheduledTaskExecutor({
                opener: createScheduledTaskEnvelopeOpener({
                    loadKey: async () => key,
                    machineId: 'machine_1',
                    seenFile: join(tempDir, 'seen.json'),
                }),
                loadKey: async () => key,
                spawnSession,
                stopSession,
                reportRun,
                fetchDooTaskProfile: async () => null,
                bootstrapDir: join(tempDir, 'boot'),
            });

            const payload = makeDispatch(baseEnvelope({ timeoutSec: 60 }));
            await executor.dispatch(payload);

            await vi.waitFor(() => {
                expect(reportRun).toHaveBeenCalledWith(expect.objectContaining({
                    runId: payload.runId,
                    status: 'running',
                }));
            });

            executor.onSessionExited('sess_exited');

            await vi.advanceTimersByTimeAsync(120_000);
            expect(stopSession).not.toHaveBeenCalled();
            expect(reportRun).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'timed_out' }));
            executor.stopAll();
        } finally {
            vi.useRealTimers();
        }
    });

    it('extends the inactivity watchdog via touchRun and only times out after continuous inactivity', async () => {
        vi.useFakeTimers();
        try {
            const spawnSession = vi.fn(async () => ({ type: 'success' as const, sessionId: 'sess_long' }));
            const reportRun = vi.fn(async () => {});
            const stopSession = vi.fn(() => true);

            const executor = createScheduledTaskExecutor({
                opener: createScheduledTaskEnvelopeOpener({
                    loadKey: async () => key,
                    machineId: 'machine_1',
                    seenFile: join(tempDir, 'seen.json'),
                }),
                loadKey: async () => key,
                spawnSession,
                stopSession,
                reportRun,
                fetchDooTaskProfile: async () => null,
                bootstrapDir: join(tempDir, 'boot'),
            });

            const payload = makeDispatch(baseEnvelope({ timeoutSec: 60 }));
            await executor.dispatch(payload);

            await vi.waitFor(() => {
                expect(reportRun).toHaveBeenCalledWith(expect.objectContaining({
                    runId: payload.runId,
                    status: 'running',
                }));
            });

            // 45s pass -> new message arrives -> watchdog resets
            await vi.advanceTimersByTimeAsync(45_000);
            expect(executor.touchRun(payload.runId, 'wrong_token')).toBe(false);
            expect(executor.touchRun(payload.runId, payload.dispatchToken)).toBe(true);

            // Another 45s pass (90s total > 60s timeout) -> still alive because idle is only 45s
            await vi.advanceTimersByTimeAsync(45_000);
            expect(stopSession).not.toHaveBeenCalled();

            // Another 20s pass with no activity (65s idle > 60s) -> times out
            await vi.advanceTimersByTimeAsync(20_000);
            expect(stopSession).toHaveBeenCalledWith('sess_long');
            await vi.waitFor(() => {
                expect(reportRun).toHaveBeenCalledWith(expect.objectContaining({
                    runId: payload.runId,
                    status: 'timed_out',
                    sessionId: 'sess_long',
                    errorCode: 'TIMEOUT',
                }));
            });
            executor.stopAll();
        } finally {
            vi.useRealTimers();
        }
    });

    it('revives an offline/archived Claude reuse session in place via persistent resume snapshot', async () => {
        const reusedCwd = join(tempDir, 'reused-claude');
        mkdirSync(reusedCwd, { recursive: true });
        let capturedBootstrapPath: string | undefined;

        const spawnSession = vi.fn(async (opts: any) => {
            capturedBootstrapPath = opts.environmentVariables?.[HAPPY_SCHEDULED_TASK_BOOTSTRAP_ENV];
            return { type: 'success' as const, sessionId: 'sess_claude_prev' };
        });
        const reportRun = vi.fn(async () => {});

        const executor = createScheduledTaskExecutor({
            opener: createScheduledTaskEnvelopeOpener({
                loadKey: async () => key,
                machineId: 'machine_1',
                seenFile: join(tempDir, 'seen-revive-claude.json'),
            }),
            loadKey: async () => key,
            spawnSession,
            stopSession: vi.fn(() => true),
            reportRun,
            fetchDooTaskProfile: async () => null,
            readResumeSnapshot: (sid) => sid === 'sess_claude_prev'
                ? {
                    version: 1,
                    sessionId: 'sess_claude_prev',
                    sessionTag: 'tag-claude-1',
                    encryptionKeyBase64: 'ZW5jLWtleQ==',
                    agent: 'claude',
                    cwd: reusedCwd,
                    nativeSessionId: 'claude-native-1',
                    appendSystemPrompt: 'Keep context',
                    extraEnv: { HAPPY_EXTRA_MCP_SERVERS: '[{"name":"dootask"}]' },
                    hibernatedAt: Date.now() - 10_000,
                }
                : null,
            findClaudeProjectId: async (nativeId) => nativeId === 'claude-native-1' ? 'proj-1' : null,
            bootstrapDir: join(tempDir, 'boot'),
        });

        const payload: ScheduledTaskDispatchPayload = {
            ...makeDispatch(baseEnvelope({ sessionMode: 'reuse', agent: 'claude' })),
            reuseSessionId: 'sess_claude_prev',
        };

        await executor.dispatch(payload);

        await vi.waitFor(() => {
            expect(spawnSession).toHaveBeenCalledWith(expect.objectContaining({
                directory: reusedCwd,
                agent: 'claude',
                resumeSessionId: 'claude-native-1',
                skipForkSession: true,
                appendSystemPrompt: 'Keep context',
                environmentVariables: expect.objectContaining({
                    [WAKE_IN_PLACE_ENV]: '1',
                    [WAKE_SESSION_TAG_ENV]: 'tag-claude-1',
                    [WAKE_ENCRYPTION_KEY_ENV]: 'ZW5jLWtleQ==',
                    HAPPY_EXTRA_MCP_SERVERS: '[{"name":"dootask"}]',
                }),
            }));
        });

        expect(capturedBootstrapPath).toBeTruthy();
        process.env[HAPPY_SCHEDULED_TASK_BOOTSTRAP_ENV] = capturedBootstrapPath;
        const bootstrap = readScheduledTaskBootstrap();
        expect(bootstrap?.revivedInPlace).toBe(true);
        expect(bootstrap?.contextResetNotice).toBeUndefined();
        executor.stopAll();
    });

    it('unarchives and revives an archived Codex reuse session in place', async () => {
        const reusedCwd = join(tempDir, 'reused-codex');
        mkdirSync(reusedCwd, { recursive: true });
        const restoredRollout = join(tempDir, 'restored-rollout.jsonl');
        writeFileSync(restoredRollout, '{}');

        const spawnSession = vi.fn(async () => ({ type: 'success' as const, sessionId: 'sess_codex_prev' }));
        const restoreCodexSession = vi.fn(async () => '/tmp/codex-home');
        const findCodexSessionFile = vi.fn((_id: string, codexHome?: string) => codexHome ? restoredRollout : null);

        const executor = createScheduledTaskExecutor({
            opener: createScheduledTaskEnvelopeOpener({
                loadKey: async () => key,
                machineId: 'machine_1',
                seenFile: join(tempDir, 'seen-revive-codex.json'),
            }),
            loadKey: async () => key,
            spawnSession,
            stopSession: vi.fn(() => true),
            reportRun: vi.fn(async () => {}),
            fetchDooTaskProfile: async () => null,
            readResumeSnapshot: (sid) => sid === 'sess_codex_prev'
                ? {
                    version: 1,
                    sessionId: 'sess_codex_prev',
                    sessionTag: 'tag-codex-1',
                    encryptionKeyBase64: 'Y29kZXgta2V5',
                    agent: 'codex',
                    cwd: reusedCwd,
                    nativeSessionId: 'codex-thread-9',
                    hibernatedAt: Date.now() - 10_000,
                }
                : null,
            findCodexSessionFile,
            restoreCodexSession,
            bootstrapDir: join(tempDir, 'boot'),
        });

        const payload: ScheduledTaskDispatchPayload = {
            ...makeDispatch(baseEnvelope({ sessionMode: 'reuse', agent: 'codex' })),
            reuseSessionId: 'sess_codex_prev',
        };

        await executor.dispatch(payload);

        await vi.waitFor(() => {
            expect(restoreCodexSession).toHaveBeenCalledWith('codex-thread-9');
            expect(spawnSession).toHaveBeenCalledWith(expect.objectContaining({
                directory: reusedCwd,
                agent: 'codex',
                resumeSessionId: restoredRollout,
                skipForkSession: true,
                environmentVariables: expect.objectContaining({
                    [WAKE_IN_PLACE_ENV]: '1',
                    [WAKE_SESSION_TAG_ENV]: 'tag-codex-1',
                    CODEX_HOME: '/tmp/codex-home',
                }),
            }));
        });
        executor.stopAll();
    });

    it('falls back to a fresh session with an explicit contextResetNotice when native history is missing', async () => {
        const reusedCwd = join(tempDir, 'reused-missing');
        mkdirSync(reusedCwd, { recursive: true });
        let capturedBootstrapPath: string | undefined;

        const spawnSession = vi.fn(async (opts: any) => {
            capturedBootstrapPath = opts.environmentVariables?.[HAPPY_SCHEDULED_TASK_BOOTSTRAP_ENV];
            return { type: 'success' as const, sessionId: 'sess_fresh_fallback' };
        });

        const executor = createScheduledTaskExecutor({
            opener: createScheduledTaskEnvelopeOpener({
                loadKey: async () => key,
                machineId: 'machine_1',
                seenFile: join(tempDir, 'seen-fallback.json'),
            }),
            loadKey: async () => key,
            spawnSession,
            stopSession: vi.fn(() => true),
            reportRun: vi.fn(async () => {}),
            fetchDooTaskProfile: async () => null,
            readResumeSnapshot: () => ({
                version: 1,
                sessionId: 'sess_gone',
                sessionTag: 'tag-gone',
                agent: 'claude',
                cwd: reusedCwd,
                nativeSessionId: 'deleted-native-id',
                hibernatedAt: Date.now() - 10_000,
            }),
            findClaudeProjectId: async () => null,
            bootstrapDir: join(tempDir, 'boot'),
        });

        const payload: ScheduledTaskDispatchPayload = {
            ...makeDispatch(baseEnvelope({ sessionMode: 'reuse', agent: 'claude' })),
            reuseSessionId: 'sess_gone',
        };

        await executor.dispatch(payload);

        await vi.waitFor(() => {
            expect(spawnSession).toHaveBeenCalledWith(expect.objectContaining({
                directory: '/repo',
                agent: 'claude',
            }));
        });
        const spawnArgs = spawnSession.mock.calls[0][0];
        expect(spawnArgs.resumeSessionId).toBeUndefined();
        expect(spawnArgs.environmentVariables?.[WAKE_IN_PLACE_ENV]).toBeUndefined();

        expect(capturedBootstrapPath).toBeTruthy();
        process.env[HAPPY_SCHEDULED_TASK_BOOTSTRAP_ENV] = capturedBootstrapPath;
        const bootstrap = readScheduledTaskBootstrap();
        expect(bootstrap?.revivedInPlace).toBeUndefined();
        expect(bootstrap?.contextResetNotice).toContain('原 Claude 会话历史文件已不存在');
        executor.stopAll();
    });
});
