import { afterEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';
import { ApiSessionClient } from '@/api/apiSession';
import { decodeBase64, decrypt, encodeBase64, encrypt } from '@/api/encryption';
import { startHappyServer } from '@/claude/utils/startHappyServer';

type StartedHappyServer = Awaited<ReturnType<typeof startHappyServer>>;
import { handlePlatformCommand } from './platformCommands';
import {
    HAPPY_SESSION_BRIDGE_TOKEN_ENV,
    HAPPY_SESSION_BRIDGE_URL_ENV,
    HAPPY_SESSION_ID_ENV,
} from './sessionBridge';
import { openPeerPayload, sealPeerPayload } from './sessionPeer';
import { SESSION_PEER_CONTROL_RPC } from './subsession';
import {
    openManualTrigger,
    sealScheduledRunResult,
    sealScheduledTask,
} from '@/scheduledTasks/seal';

const { mockIo } = vi.hoisted(() => ({
    mockIo: vi.fn(),
}));

vi.mock('socket.io-client', () => ({
    io: mockIo,
}));

async function runCliJson(
    command: 'session' | 'subsession' | 'schedule',
    argv: string[],
    envOverrides: Record<string, string>,
): Promise<{ exitCode: number; json: any }> {
    const prevEnv: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(envOverrides)) {
        prevEnv[k] = process.env[k];
        process.env[k] = v;
    }
    let stdout = '';
    let stderr = '';
    const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
        stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        return true;
    }) as typeof process.stdout.write);
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
        stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        return true;
    }) as typeof process.stderr.write);
    try {
        const exitCode = await handlePlatformCommand(command, argv);
        const raw = (stdout || stderr).trim();
        return { exitCode, json: raw ? JSON.parse(raw) : null };
    } finally {
        outSpy.mockRestore();
        errSpy.mockRestore();
        for (const [k, v] of Object.entries(prevEnv)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    }
}

describe('automated ops CLI commands (mark-read, session stop/archive, schedule ops)', () => {
    const servers: StartedHappyServer[] = [];

    afterEach(async () => {
        while (servers.length > 0) {
            await servers.pop()!.stop();
        }
        vi.restoreAllMocks();
    });

    it('routes session mark-read, stop, archive, and list --unread-only through the session bridge', async () => {
        const fakeClient = {
            sessionId: 'sess-self',
            getMetadataSnapshot: () => ({ machineId: 'm1', path: '/repo', flavor: 'claude' }),
            getCrossMachinePolicy: vi.fn(async () => ({ defaultAction: 'allow', rules: [] })),
            peerListSessions: vi.fn(async () => ({
                currentSessionId: 'sess-self',
                sessions: [{ sessionId: 'sess-a', unread: true, active: true }],
            })),
            peerMarkSessionRead: vi.fn(async (id: string, opts?: { unread?: boolean }) => ({
                sessionId: id,
                completionDismissedAt: opts?.unread ? 0 : 123456,
                unread: Boolean(opts?.unread),
                status: opts?.unread ? 'marked_unread' : 'marked_read',
            })),
            peerMarkAllSessionsRead: vi.fn(async () => ({
                all: true,
                updatedCount: 2,
                updated: [
                    { sessionId: 'sess-a', completionDismissedAt: 123456, unread: false, status: 'marked_read' },
                    { sessionId: 'sess-b', completionDismissedAt: 123456, unread: false, status: 'marked_read' },
                ],
            })),
            peerSessionControl: vi.fn(async (id: string, action: 'stop' | 'archive') => ({
                ok: true,
                sessionId: id,
                action,
                status: action === 'stop' ? 'stopped' : 'archived',
            })),
        } as unknown as ApiSessionClient;

        const server = await startHappyServer(fakeClient, { publishCliBridge: false });
        servers.push(server);
        const env = {
            [HAPPY_SESSION_ID_ENV]: 'sess-self',
            [HAPPY_SESSION_BRIDGE_URL_ENV]: server.bridgeUrl,
            [HAPPY_SESSION_BRIDGE_TOKEN_ENV]: server.bridgeToken,
        };

        const listed = await runCliJson('session', ['list', '--unread-only'], env);
        expect(listed.exitCode).toBe(0);
        expect(fakeClient.peerListSessions).toHaveBeenCalledWith(expect.objectContaining({ unreadOnly: true }));

        const singleRead = await runCliJson('session', ['mark-read', 'sess-a'], env);
        expect(singleRead.exitCode).toBe(0);
        expect(singleRead.json).toEqual({
            ok: true,
            data: { sessionId: 'sess-a', completionDismissedAt: 123456, unread: false, status: 'marked_read' },
        });
        expect(fakeClient.peerMarkSessionRead).toHaveBeenCalledWith('sess-a', { unread: undefined });

        const selfRead = await runCliJson('session', ['mark-read', '--self'], env);
        expect(selfRead.exitCode).toBe(0);
        expect(fakeClient.peerMarkSessionRead).toHaveBeenCalledWith('sess-self', { unread: undefined });

        const batchRead = await runCliJson('session', ['mark-read', 'sess-a', 'sess-b'], env);
        expect(batchRead.exitCode).toBe(0);
        expect(batchRead.json.data.results).toHaveLength(2);

        const allRead = await runCliJson('session', ['mark-read', '--all', '--machine', 'm1'], env);
        expect(allRead.exitCode).toBe(0);
        expect(fakeClient.peerMarkAllSessionsRead).toHaveBeenCalledWith({ machineId: 'm1', includeSelf: true });

        const invalidAllUnread = await runCliJson('session', ['mark-read', '--all', '--unread'], env);
        expect(invalidAllUnread.exitCode).toBe(1);
        expect(invalidAllUnread.json.error.code).toBe('invalid_arguments');

        const stopped = await runCliJson('session', ['stop', 'sess-a'], env);
        expect(stopped.exitCode).toBe(0);
        expect(stopped.json.data).toEqual({ sessionId: 'sess-a', action: 'stop', status: 'stopped' });

        const archivedBatch = await runCliJson('session', ['archive', 'sess-a', 'sess-b'], env);
        expect(archivedBatch.exitCode).toBe(0);
        expect(archivedBatch.json.data).toEqual({
            action: 'archive',
            results: [
                { sessionId: 'sess-a', action: 'archive', status: 'archived' },
                { sessionId: 'sess-b', action: 'archive', status: 'archived' },
            ],
        });
    });

    it('routes schedule mark-read, list --unread-only, summary, runs, trigger, and cancel through the session bridge', async () => {
        const fakeClient = {
            sessionId: 'sess-self',
            getMetadataSnapshot: () => ({ machineId: 'm1', path: '/repo', flavor: 'claude' }),
            getCrossMachinePolicy: vi.fn(async () => ({ defaultAction: 'allow', rules: [] })),
            scheduledTaskList: vi.fn(async () => [{ id: 'task-1', unread: true }]),
            scheduledTaskSummary: vi.fn(async () => ({
                enabledCount: 2,
                inactiveCount: 1,
                unreadCount: 1,
                dot: 'completed',
                hasRunning: false,
            })),
            scheduledTaskMarkRead: vi.fn(async (args: any) => (
                args.all
                    ? { all: true, updatedCount: 1, updated: [{ taskId: 'task-1', lastViewedAt: '2026-12-24T05:00:00.000Z' }] }
                    : { taskId: args.taskId ?? args.taskIds?.[0], lastViewedAt: '2026-12-24T05:00:00.000Z' }
            )),
            scheduledTaskRuns: vi.fn(async (args: any) => ({
                taskId: args.taskId,
                runs: [{ id: 'run-1', status: 'succeeded', sessionId: 'sess-run-1', outputSummary: 'All healthy' }],
                hasMore: false,
                nextCursor: null,
            })),
            scheduledTaskTrigger: vi.fn(async (taskId: string) => ({
                taskId,
                machineId: 'm1',
                title: 'Nightly check',
                run: { id: 'run-2', status: 'dispatching' },
            })),
            scheduledTaskCancelRun: vi.fn(async (runId: string) => ({
                runId,
                run: { id: runId, status: 'cancelled' },
            })),
        } as unknown as ApiSessionClient;

        const server = await startHappyServer(fakeClient, { publishCliBridge: false });
        servers.push(server);
        const env = {
            [HAPPY_SESSION_ID_ENV]: 'sess-self',
            [HAPPY_SESSION_BRIDGE_URL_ENV]: server.bridgeUrl,
            [HAPPY_SESSION_BRIDGE_TOKEN_ENV]: server.bridgeToken,
        };

        const listed = await runCliJson('schedule', ['list', '--unread-only'], env);
        expect(listed.exitCode).toBe(0);
        expect(fakeClient.scheduledTaskList).toHaveBeenCalledWith(expect.objectContaining({ unreadOnly: true }));

        const summary = await runCliJson('schedule', ['summary'], env);
        expect(summary.exitCode).toBe(0);
        expect(summary.json.data.unreadCount).toBe(1);

        const markOne = await runCliJson('schedule', ['mark-read', 'task-1'], env);
        expect(markOne.exitCode).toBe(0);
        expect(fakeClient.scheduledTaskMarkRead).toHaveBeenCalledWith({ taskId: 'task-1' });

        const markAll = await runCliJson('schedule', ['viewed', '--all'], env);
        expect(markAll.exitCode).toBe(0);
        expect(fakeClient.scheduledTaskMarkRead).toHaveBeenCalledWith({ all: true });

        const runs = await runCliJson('schedule', ['runs', 'task-1', '--limit', '5', '--before-id', 'run-0'], env);
        expect(runs.exitCode).toBe(0);
        expect(fakeClient.scheduledTaskRuns).toHaveBeenCalledWith({
            taskId: 'task-1',
            limit: 5,
            beforeId: 'run-0',
        });

        const triggered = await runCliJson('schedule', ['run', 'task-1'], env);
        expect(triggered.exitCode).toBe(0);
        expect(fakeClient.scheduledTaskTrigger).toHaveBeenCalledWith('task-1');

        const cancelled = await runCliJson('schedule', ['cancel', 'run-2'], env);
        expect(cancelled.exitCode).toBe(0);
        expect(fakeClient.scheduledTaskCancelRun).toHaveBeenCalledWith('run-2');
    });

    it('routes subsession mark-read (single, --batch, --all) and list --unread-only through the session bridge', async () => {
        const fakeClient = {
            sessionId: 'sess-parent',
            getMetadataSnapshot: () => ({ machineId: 'm1', path: '/repo', flavor: 'claude' }),
            subsessionList: vi.fn(async (args: any) => ({
                parentSessionId: 'sess-parent',
                summary: { total: 2, running: 0, completed: 2, failed: 0, stopped: 0, archived: 0 },
                subsessions: args?.batchId === 'batch-1'
                    ? [
                        { sessionId: 'sub-1', batchId: 'batch-1', unread: true, active: true },
                        { sessionId: 'sub-2', batchId: 'batch-1', unread: false, active: true },
                    ]
                    : [
                        { sessionId: 'sub-1', batchId: 'batch-1', unread: true, active: true },
                        { sessionId: 'sub-3', batchId: 'batch-2', unread: true, active: true },
                    ],
            })),
            peerMarkSessionRead: vi.fn(async (id: string, opts?: { unread?: boolean; asParent?: boolean }) => ({
                sessionId: id,
                completionDismissedAt: opts?.unread ? 0 : 999999,
                unread: Boolean(opts?.unread),
                status: opts?.unread ? 'marked_unread' : 'marked_read',
            })),
        } as unknown as ApiSessionClient;

        const server = await startHappyServer(fakeClient, { publishCliBridge: false });
        servers.push(server);
        const env = {
            [HAPPY_SESSION_ID_ENV]: 'sess-parent',
            [HAPPY_SESSION_BRIDGE_URL_ENV]: server.bridgeUrl,
            [HAPPY_SESSION_BRIDGE_TOKEN_ENV]: server.bridgeToken,
        };

        const listed = await runCliJson('subsession', ['list', '--unread-only'], env);
        expect(listed.exitCode).toBe(0);
        expect(fakeClient.subsessionList).toHaveBeenCalledWith(expect.objectContaining({ unreadOnly: true }));

        const single = await runCliJson('subsession', ['mark-read', 'sub-1'], env);
        expect(single.exitCode).toBe(0);
        expect(fakeClient.peerMarkSessionRead).toHaveBeenCalledWith('sub-1', { unread: undefined, asParent: true });

        const batch = await runCliJson('subsession', ['mark-read', '--batch', 'batch-1'], env);
        expect(batch.exitCode).toBe(0);
        expect(batch.json.data).toMatchObject({ batchId: 'batch-1', updatedCount: 1 });
        expect(batch.json.data.results.map((r: any) => r.sessionId)).toEqual(['sub-1']);

        const all = await runCliJson('subsession', ['mark-read', '--all'], env);
        expect(all.exitCode).toBe(0);
        expect(all.json.data).toMatchObject({ all: true, updatedCount: 2 });
        expect(fakeClient.subsessionList).toHaveBeenCalledWith(expect.objectContaining({ activeOnly: true, unreadOnly: true }));

        const invalid = await runCliJson('subsession', ['mark-read', '--all', '--unread'], env);
        expect(invalid.exitCode).toBe(1);
        expect(invalid.json.error.code).toBe('invalid_arguments');
    });

    it('implements ApiSessionClient scheduled task unread, mark-read, runs, trigger seal, and cancel', async () => {
        const accountKey = new Uint8Array(32).fill(7);
        const mockSocket = {
            connect: vi.fn(),
            on: vi.fn(),
            off: vi.fn(),
            disconnect: vi.fn(),
            close: vi.fn(),
            connected: true,
            timeout: vi.fn(),
            emitWithAck: vi.fn(),
        };
        mockSocket.timeout.mockReturnValue(mockSocket);
        mockIo.mockReturnValue(mockSocket);

        const client = new ApiSessionClient('tok', {
            id: 'sess-ops',
            seq: 0,
            metadata: {
                path: '/repo',
                host: 'ops-host',
                machineId: 'm1',
                homeDir: '/home/ops',
                happyHomeDir: '/home/ops/.happy-next',
                happyLibDir: '/home/ops/.happy/lib',
                happyToolsDir: '/home/ops/.happy/tools',
            },
            metadataVersion: 1,
            agentState: null,
            agentStateVersion: 0,
            encryptionKey: new Uint8Array(32).fill(3),
            encryptionVariant: 'legacy',
        }, async () => accountKey);

        const sealedTask = sealScheduledTask({
            kind: 'scheduled-task',
            taskType: 'agent',
            version: 1,
            taskId: 'task-1',
            machineId: 'm1',
            directory: '/repo',
            agent: 'claude',
            title: 'Health Check',
            prompt: 'Check services',
            schedule: { kind: 'daily', hour: 9, minute: 0 },
            timezone: 'UTC',
            offlinePolicy: 'skip',
            offlineGraceSec: 3600,
            permissionMode: 'default',
            useWorktree: false,
            sessionMode: 'new',
            timeoutSec: 600,
        }, accountKey);
        const sealedRunRes = sealScheduledRunResult({
            kind: 'scheduled-run-result',
            taskId: 'task-1',
            runId: 'run-1',
            outputSummary: 'All green',
            errorMessage: null,
        }, accountKey);

        const getSpy = vi.spyOn(axios, 'get').mockImplementation(async (url: string) => {
            if (url.endsWith('/v1/scheduled-tasks')) {
                return {
                    data: {
                        tasks: [
                            {
                                id: 'task-1',
                                enabled: true,
                                machineId: 'm1',
                                scheduleSpec: { kind: 'daily', hour: 9, minute: 0 },
                                timezone: 'UTC',
                                lastRunAt: '2026-12-24T04:00:00.000Z',
                                lastRunStatus: 'succeeded',
                                lastViewedAt: null,
                                sealedPayload: sealedTask,
                            },
                            {
                                id: 'task-2',
                                enabled: true,
                                machineId: 'm1',
                                scheduleSpec: { kind: 'daily', hour: 10, minute: 0 },
                                timezone: 'UTC',
                                lastRunAt: '2026-12-24T03:00:00.000Z',
                                lastRunStatus: 'succeeded',
                                lastViewedAt: '2026-12-24T03:05:00.000Z',
                                sealedPayload: sealedTask,
                            },
                        ],
                    },
                } as any;
            }
            if (url.endsWith('/v1/scheduled-tasks/summary')) {
                return { data: { enabledCount: 2, unreadCount: 1, dot: 'completed', hasRunning: false } } as any;
            }
            if (url.endsWith('/v1/scheduled-tasks/task-1/runs')) {
                return {
                    data: {
                        runs: [{
                            id: 'run-1',
                            taskId: 'task-1',
                            machineId: 'm1',
                            status: 'succeeded',
                            sessionId: 'sess-run-1',
                            sealedResult: sealedRunRes,
                        }],
                        hasMore: false,
                        nextCursor: null,
                    },
                } as any;
            }
            if (url.endsWith('/v1/scheduled-tasks/task-1')) {
                return { data: { task: { id: 'task-1', machineId: 'm1', sealedPayload: sealedTask } } } as any;
            }
            throw new Error(`Unexpected GET ${url}`);
        });

        let capturedTriggerSeal = '';
        const postSpy = vi.spyOn(axios, 'post').mockImplementation(async (url: string, body?: any) => {
            if (url.endsWith('/v1/scheduled-tasks/task-1/viewed')) {
                return { data: { taskId: 'task-1', lastViewedAt: '2026-12-24T05:00:00.000Z' } } as any;
            }
            if (url.endsWith('/v1/scheduled-tasks/viewed-all')) {
                return { data: { updated: [{ taskId: 'task-1', lastViewedAt: '2026-12-24T05:00:00.000Z' }] } } as any;
            }
            if (url.endsWith('/v1/scheduled-tasks/task-1/trigger')) {
                capturedTriggerSeal = body?.manualTriggerSeal ?? '';
                return { data: { run: { id: 'run-2', taskId: 'task-1', status: 'dispatching' } } } as any;
            }
            if (url.endsWith('/v1/scheduled-tasks/runs/run-2/cancel')) {
                return { data: { run: { id: 'run-2', taskId: 'task-1', status: 'cancelled' } } } as any;
            }
            throw new Error(`Unexpected POST ${url}`);
        });

        const unreadOnly = await client.scheduledTaskList({ unreadOnly: true });
        expect(unreadOnly.map((t) => t.id)).toEqual(['task-1']);
        expect(unreadOnly[0].unread).toBe(true);

        const summary = await client.scheduledTaskSummary();
        expect(summary.unreadCount).toBe(1);

        const markSingle = await client.scheduledTaskMarkRead({ taskId: 'task-1' });
        expect(markSingle).toEqual({ taskId: 'task-1', lastViewedAt: '2026-12-24T05:00:00.000Z' });

        const markAll = await client.scheduledTaskMarkRead({ all: true });
        expect(markAll).toMatchObject({ all: true, updatedCount: 1 });

        const runs = await client.scheduledTaskRuns({ taskId: 'task-1', limit: 10 });
        expect(runs.runs[0]).toMatchObject({ id: 'run-1', outputSummary: 'All green', sessionId: 'sess-run-1' });

        const triggered = await client.scheduledTaskTrigger('task-1');
        expect(triggered.run).toMatchObject({ id: 'run-2', status: 'dispatching' });
        const openedManual = openManualTrigger(capturedTriggerSeal, accountKey);
        expect(openedManual).toMatchObject({ taskId: 'task-1', machineId: 'm1', kind: 'scheduled-task-manual' });

        const cancelled = await client.scheduledTaskCancelRun('run-2');
        expect(cancelled.run).toMatchObject({ id: 'run-2', status: 'cancelled' });

        expect(getSpy).toHaveBeenCalled();
        expect(postSpy).toHaveBeenCalled();
    });

    it('handles peer control mark-read and session-scoped stop/archive while preserving subsession guard', async () => {
        const accountKey = new Uint8Array(32).fill(9);
        const encKey = new Uint8Array(32).fill(5);
        let latestMetadataEnc = '';
        const mockSocket = {
            connect: vi.fn(),
            on: vi.fn(),
            off: vi.fn(),
            disconnect: vi.fn(),
            close: vi.fn(),
            connected: true,
            timeout: vi.fn(),
            emitWithAck: vi.fn(async (event: string, payload: any) => {
                if (event === 'update-metadata') {
                    latestMetadataEnc = payload.metadata;
                    return { result: 'success', version: payload.expectedVersion + 1, metadata: payload.metadata };
                }
                return { ok: false };
            }),
        };
        mockSocket.timeout.mockReturnValue(mockSocket);
        mockIo.mockReturnValue(mockSocket);

        const now = Date.now();
        const target = new ApiSessionClient('tok', {
            id: 'sess-target',
            seq: 0,
            metadata: {
                path: '/repo',
                host: 'ops-host',
                machineId: 'm1',
                homeDir: '/home/ops',
                happyHomeDir: '/home/ops/.happy-next',
                happyLibDir: '/home/ops/.happy/lib',
                happyToolsDir: '/home/ops/.happy/tools',
            },
            metadataVersion: 2,
            agentState: { taskCompleted: now - 1000 },
            agentStateVersion: 1,
            encryptionKey: encKey,
            encryptionVariant: 'legacy',
        }, async () => accountKey);

        // mark-read via peer control updates completionDismissedAt
        const markReadReq = sealPeerPayload({
            v: 1,
            purpose: 'session-peer-control',
            fromSessionId: 'sess-caller',
            targetSessionId: 'sess-target',
            action: 'mark-read',
            issuedAt: now,
        }, accountKey);
        const markReadRes = await (target as any).handleSessionPeerControl(markReadReq);
        const openedRead = openPeerPayload<any>(markReadRes, accountKey, { purpose: 'session-peer-response' });
        expect(openedRead).toMatchObject({ ok: true, sessionId: 'sess-target', action: 'mark-read', unread: false });
        expect(openedRead.completionDismissedAt).toBeGreaterThanOrEqual(now - 1000);
        const savedMeta = decrypt(encKey, 'legacy', decodeBase64(latestMetadataEnc));
        expect(savedMeta.completionDismissedAt).toBe(openedRead.completionDismissedAt);

        // default subsession scope still refuses non-subsession stop
        const subStopReq = sealPeerPayload({
            v: 1,
            purpose: 'session-peer-control',
            fromSessionId: 'sess-caller',
            targetSessionId: 'sess-target',
            action: 'stop',
            issuedAt: now,
        }, accountKey);
        const subStopRes = await (target as any).handleSessionPeerControl(subStopReq);
        const openedSubStop = openPeerPayload<any>(subStopRes, accountKey, { purpose: 'session-peer-response' });
        expect(openedSubStop).toMatchObject({ ok: false, code: 'not_a_subsession' });

        // session scope allows non-subsession stop
        const sessStopReq = sealPeerPayload({
            v: 1,
            purpose: 'session-peer-control',
            fromSessionId: 'sess-caller',
            targetSessionId: 'sess-target',
            action: 'stop',
            scope: 'session',
            issuedAt: now,
        }, accountKey);
        const sessStopRes = await (target as any).handleSessionPeerControl(sessStopReq);
        const openedSessStop = openPeerPayload<any>(sessStopRes, accountKey, { purpose: 'session-peer-response' });
        expect(openedSessStop).toMatchObject({ ok: true, sessionId: 'sess-target', action: 'stop', status: 'stopped' });

        // Offline mark-read on an already inactive session is a no-op without emitting update-metadata
        vi.spyOn(target, 'callMachineRpc').mockRejectedValueOnce(new Error('RPC method not available'));
        vi.spyOn(axios, 'get').mockResolvedValueOnce({
            data: { metadata: encodeBase64(encrypt(encKey, 'legacy', { path: '/repo' })), metadataVersion: 3, active: false },
        } as any);
        const emitCountBefore = mockSocket.emitWithAck.mock.calls.length;
        const inactiveRes = await target.peerMarkSessionRead('sess-inactive');
        expect(inactiveRes).toEqual({
            sessionId: 'sess-inactive',
            completionDismissedAt: null,
            unread: false,
            status: 'already_inactive',
        });
        expect(mockSocket.emitWithAck.mock.calls.length).toBe(emitCountBefore);

        // Offline archive calls POST /v1/sessions/:id/end
        vi.spyOn(target, 'callMachineRpc').mockRejectedValueOnce(new Error('RPC method not available'));
        const postSpy = vi.spyOn(axios, 'post').mockResolvedValue({ data: { ok: true } } as any);
        vi.spyOn(axios, 'get').mockResolvedValueOnce({
            data: { metadata: encodeBase64(encrypt(encKey, 'legacy', { path: '/repo' })), metadataVersion: 4 },
        } as any);
        const archivedOffline = await target.peerSessionControl('sess-offline', 'archive');
        expect(archivedOffline).toEqual({
            ok: true,
            sessionId: 'sess-offline',
            action: 'archive',
            status: 'archived_offline',
        });
        expect(postSpy).toHaveBeenCalledWith(
            expect.stringContaining('/v1/sessions/sess-offline/end'),
            {},
            expect.anything(),
        );
        expect(SESSION_PEER_CONTROL_RPC).toBe('session-peer-control');
    });

    it('defers self mark-read dismissal through turn end, silences ready/push, and clears on next turn or interruption', async () => {
        const accountKey = new Uint8Array(32).fill(9);
        const encKey = new Uint8Array(32).fill(6);
        const ackOrder: string[] = [];
        let latestMetadataEnc = '';
        let latestAgentStateEnc = '';
        const emittedEvents: any[] = [];
        const mockSocket: any = {
            connect: vi.fn(),
            on: vi.fn(),
            off: vi.fn(),
            disconnect: vi.fn(),
            close: vi.fn(),
            connected: true,
            volatile: { emit: vi.fn() },
            emit: vi.fn((event: string, payload: any) => {
                if (event === 'message' && typeof payload?.message === 'string') {
                    emittedEvents.push(decrypt(encKey, 'legacy', decodeBase64(payload.message)));
                }
            }),
            timeout: vi.fn(),
            emitWithAck: vi.fn(async (event: string, payload: any) => {
                ackOrder.push(event);
                if (event === 'update-metadata') {
                    latestMetadataEnc = payload.metadata;
                    return { result: 'success', version: payload.expectedVersion + 1, metadata: payload.metadata };
                }
                if (event === 'update-state') {
                    latestAgentStateEnc = payload.agentState;
                    return { result: 'success', version: payload.expectedVersion + 1, agentState: payload.agentState };
                }
                return { ok: false };
            }),
        };
        mockSocket.timeout.mockReturnValue(mockSocket);
        mockIo.mockReturnValue(mockSocket);

        const baseTime = Date.now() - 10_000;
        const client = new ApiSessionClient('tok', {
            id: 'sess-self-defer',
            seq: 0,
            metadata: {
                path: '/repo',
                host: 'ops-host',
                machineId: 'm1',
                homeDir: '/home/ops',
                happyHomeDir: '/home/ops/.happy-next',
                happyLibDir: '/home/ops/.happy/lib',
                happyToolsDir: '/home/ops/.happy/tools',
            },
            metadataVersion: 1,
            agentState: { taskCompleted: baseTime },
            agentStateVersion: 1,
            encryptionKey: encKey,
            encryptionVariant: 'legacy',
        }, async () => accountKey);

        // Turn 1: AI marks itself read mid-turn
        client.keepAlive(true, 'remote');
        const markRes = await client.peerMarkSessionRead('sess-self-defer');
        expect(markRes.deferredUntilTurnEnd).toBe(true);
        expect(markRes.unread).toBe(false);

        // Updating unrelated agentState (e.g. a permission request) must NOT consume turn-end dismissal
        ackOrder.length = 0;
        client.updateAgentState((s) => ({
            ...s,
            requests: {
                req1: { tool: 'Bash', arguments: {}, createdAt: baseTime + 100 },
            },
        }));
        await vi.waitFor(() => {
            expect(ackOrder).toEqual(['update-state']);
        });

        // Turn 1 ends: ready event becomes silent, completion push is suppressed once,
        // and completionDismissedAt is advanced BEFORE taskCompleted is written.
        ackOrder.length = 0;
        emittedEvents.length = 0;
        client.keepAlive(false, 'remote');
        client.sendSessionEvent({ type: 'ready' });
        expect(emittedEvents).toHaveLength(1);
        expect(emittedEvents[0].content.data).toEqual({ type: 'ready', silent: true });

        expect(client.consumeCompletionPushSuppression()).toBe(true);
        expect(client.consumeCompletionPushSuppression()).toBe(false);

        const turn1CompletedAt = Date.now() + 5_000;
        client.updateAgentState((s) => ({ ...s, taskCompleted: turn1CompletedAt }));
        await vi.waitFor(() => {
            expect(ackOrder).toEqual(['update-metadata', 'update-state']);
        });
        const savedMetaTurn1 = decrypt(encKey, 'legacy', decodeBase64(latestMetadataEnc));
        const savedStateTurn1 = decrypt(encKey, 'legacy', decodeBase64(latestAgentStateEnc));
        expect(savedStateTurn1.taskCompleted).toBe(turn1CompletedAt);
        expect(savedMetaTurn1.completionDismissedAt).toBeGreaterThanOrEqual(turn1CompletedAt);

        // Turn 2 (normal turn without mark-read --self): ready/push/red-dot all fire normally
        ackOrder.length = 0;
        emittedEvents.length = 0;
        client.keepAlive(true, 'remote');
        client.keepAlive(false, 'remote');
        client.sendSessionEvent({ type: 'ready' });
        expect(emittedEvents[0].content.data).toEqual({ type: 'ready' });
        expect(client.consumeCompletionPushSuppression()).toBe(false);
        const turn2CompletedAt = turn1CompletedAt + 5_000;
        client.updateAgentState((s) => ({ ...s, taskCompleted: turn2CompletedAt }));
        await vi.waitFor(() => {
            expect(ackOrder).toEqual(['update-state']);
        });
        const savedMetaTurn2 = decrypt(encKey, 'legacy', decodeBase64(latestMetadataEnc));
        expect(savedMetaTurn2.completionDismissedAt).toBeLessThan(turn2CompletedAt);

        // Same-turn --unread cancels pending deferral
        emittedEvents.length = 0;
        client.keepAlive(true, 'remote');
        await client.peerMarkSessionRead('sess-self-defer');
        await client.peerMarkSessionRead('sess-self-defer', { unread: true });
        client.keepAlive(false, 'remote');
        client.sendSessionEvent({ type: 'ready' });
        expect(emittedEvents[0].content.data).toEqual({ type: 'ready' });
        expect(client.consumeCompletionPushSuppression()).toBe(false);

        // Aborted turn followed by next turn clears stale deferral
        emittedEvents.length = 0;
        client.keepAlive(true, 'remote');
        await client.peerMarkSessionRead('sess-self-defer');
        client.keepAlive(false, 'remote');
        // Next turn starts without previous turn emitting ready/taskCompleted
        client.keepAlive(true, 'remote');
        client.keepAlive(false, 'remote');
        client.sendSessionEvent({ type: 'ready' });
        expect(emittedEvents[0].content.data).toEqual({ type: 'ready' });
        expect(client.consumeCompletionPushSuppression()).toBe(false);

        // New user message dispatched mid-turn clears pending deferral (e.g. queued follow-up without idle)
        emittedEvents.length = 0;
        const onUserMsg = vi.fn();
        client.onUserMessage(onUserMsg);
        client.keepAlive(true, 'remote');
        await client.peerMarkSessionRead('sess-self-defer');
        (client as any).pendingMessageCallback({ role: 'user', content: { type: 'text', text: 'next prompt' }, meta: {} });
        expect(onUserMsg).toHaveBeenCalledTimes(1);
        client.keepAlive(false, 'remote');
        client.sendSessionEvent({ type: 'ready' });
        expect(emittedEvents[0].content.data).toEqual({ type: 'ready' });
        expect(client.consumeCompletionPushSuppression()).toBe(false);

        // External peer mark-read mid-turn does NOT defer current turn completion
        emittedEvents.length = 0;
        client.keepAlive(true, 'remote');
        const peerReq = sealPeerPayload({
            v: 1,
            purpose: 'session-peer-control',
            fromSessionId: 'sess-other',
            targetSessionId: 'sess-self-defer',
            action: 'mark-read',
            issuedAt: Date.now(),
        }, accountKey);
        await (client as any).handleSessionPeerControl(peerReq);
        client.keepAlive(false, 'remote');
        client.sendSessionEvent({ type: 'ready' });
        expect(emittedEvents[0].content.data).toEqual({ type: 'ready' });
        expect(client.consumeCompletionPushSuppression()).toBe(false);
    });

    it('arms self turn-end dismissal for mark-read --all even when self had no prior unread dot, and respects filters', async () => {
        const accountKey = new Uint8Array(32).fill(9);
        const encKey = new Uint8Array(32).fill(7);
        const emittedEvents: any[] = [];
        const ackOrder: string[] = [];
        let latestMetadataEnc = '';
        const mockSocket: any = {
            connect: vi.fn(),
            on: vi.fn(),
            off: vi.fn(),
            disconnect: vi.fn(),
            close: vi.fn(),
            connected: true,
            volatile: { emit: vi.fn() },
            emit: vi.fn((event: string, payload: any) => {
                if (event === 'message' && typeof payload?.message === 'string') {
                    emittedEvents.push(decrypt(encKey, 'legacy', decodeBase64(payload.message)));
                }
            }),
            timeout: vi.fn(),
            emitWithAck: vi.fn(async (event: string, payload: any) => {
                ackOrder.push(event);
                if (event === 'update-metadata') {
                    latestMetadataEnc = payload.metadata;
                    return { result: 'success', version: payload.expectedVersion + 1, metadata: payload.metadata };
                }
                if (event === 'update-state') {
                    return { result: 'success', version: payload.expectedVersion + 1, agentState: payload.agentState };
                }
                return { ok: false };
            }),
        };
        mockSocket.timeout.mockReturnValue(mockSocket);
        mockIo.mockReturnValue(mockSocket);

        const client = new ApiSessionClient('tok', {
            id: 'sess-all-self',
            seq: 0,
            metadata: {
                path: '/repo',
                host: 'ops-host',
                machineId: 'machine-a',
                homeDir: '/home/ops',
                happyHomeDir: '/home/ops/.happy-next',
                happyLibDir: '/home/ops/.happy/lib',
                happyToolsDir: '/home/ops/.happy/tools',
            },
            metadataVersion: 1,
            agentState: {},
            agentStateVersion: 1,
            encryptionKey: encKey,
            encryptionVariant: 'legacy',
        }, async () => accountKey);

        vi.spyOn(client, 'peerListSessions').mockResolvedValue({
            sessions: [],
            hasMore: false,
            totalMatched: 0,
        } as any);

        // --all with mismatched machine filter does NOT arm self turn dismissal
        client.keepAlive(true, 'remote');
        const otherMachineRes = await client.peerMarkAllSessionsRead({ machineId: 'machine-b' });
        expect(otherMachineRes.selfDeferredUntilTurnEnd).toBeUndefined();
        expect(client.consumeCompletionPushSuppression()).toBe(false);

        // --all with includeSelf: false does NOT arm self turn dismissal
        const excludeSelfRes = await client.peerMarkAllSessionsRead({ includeSelf: false });
        expect(excludeSelfRes.selfDeferredUntilTurnEnd).toBeUndefined();
        expect(client.consumeCompletionPushSuppression()).toBe(false);

        // Default --all (includeSelf: true) arms self turn dismissal even when unread list is empty
        const allRes = await client.peerMarkAllSessionsRead();
        expect(allRes).toEqual({
            all: true,
            updatedCount: 0,
            updated: [],
            selfDeferredUntilTurnEnd: true,
        });

        ackOrder.length = 0;
        emittedEvents.length = 0;
        client.keepAlive(false, 'remote');
        client.sendSessionEvent({ type: 'ready' });
        expect(emittedEvents[0].content.data).toEqual({ type: 'ready', silent: true });
        expect(client.consumeCompletionPushSuppression()).toBe(true);

        const completedAt = Date.now() + 2_000;
        client.updateAgentState((s) => ({ ...s, taskCompleted: completedAt }));
        await vi.waitFor(() => {
            expect(ackOrder).toEqual(['update-metadata', 'update-state']);
        });
        const savedMeta = decrypt(encKey, 'legacy', decodeBase64(latestMetadataEnc));
        expect(savedMeta.completionDismissedAt).toBeGreaterThanOrEqual(completedAt);
    });
});
