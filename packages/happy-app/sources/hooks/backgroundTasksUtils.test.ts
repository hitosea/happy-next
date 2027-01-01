import { describe, expect, it } from 'vitest';
import type { OrchestratorRunDetail } from '@/sync/apiOrchestrator';
import type { DecryptedSessionFold, Message, ToolCall } from '@/sync/typesMessage';
import {
    buildActivitySignature,
    findBackgroundTaskMessageTarget,
    mapOrchestratorRunToBackgroundTask,
} from './backgroundTasksUtils';

function makeRun(overrides: Partial<OrchestratorRunDetail> = {}): OrchestratorRunDetail {
    return {
        runId: 'run-1',
        title: '$ yarn build',
        status: 'running',
        maxConcurrency: 2,
        controllerSessionId: 'session-1',
        createdAt: '2026-12-20T14:00:00.000Z',
        updatedAt: '2026-12-20T14:01:00.000Z',
        completedAt: null,
        cancelRequestedAt: null,
        summary: { total: 1, queued: 0, running: 1, completed: 0, failed: 0, cancelled: 0 },
        tasks: [
            {
                taskId: 'task-1',
                seq: 1,
                taskKey: null,
                title: null,
                status: 'running',
                provider: 'shell',
                model: null,
                prompt: 'yarn build',
                workingDirectory: '/srv/app',
                dependsOn: [],
                retry: { maxAttempts: 1, backoffMs: 0 },
                nextAttemptAt: null,
                outputSummary: null,
                outputText: null,
                errorCode: null,
                errorMessage: null,
                createdAt: '2026-12-20T14:00:00.000Z',
                updatedAt: '2026-12-20T14:01:00.000Z',
                executions: [
                    {
                        executionId: 'exec-1',
                        attempt: 1,
                        status: 'running',
                        machineId: 'm-1',
                        provider: 'shell',
                        model: null,
                        childSessionId: null,
                        executionType: 'initial',
                        resumeMessage: null,
                        startedAt: '2026-12-20T14:00:05.000Z',
                        finishedAt: null,
                        exitCode: null,
                        signal: null,
                        errorCode: null,
                        errorMessage: null,
                        outputSummary: null,
                        outputText: 'line1\nline2',
                        createdAt: '2026-12-20T14:00:00.000Z',
                        updatedAt: '2026-12-20T14:01:00.000Z',
                    },
                ],
            },
        ],
        ...overrides,
    };
}

describe('backgroundTasksUtils', () => {
    const machineNames = new Map([
        ['m-1', 'mac-mini'],
        ['m-2', 'public-vps'],
    ]);

    it('maps an active shell run with machine names and stripped $ prefix', () => {
        const item = mapOrchestratorRunToBackgroundTask(makeRun(), machineNames);
        expect(item).toEqual({
            runId: 'run-1',
            kind: 'exec',
            title: 'yarn build',
            command: 'yarn build',
            cwd: '/srv/app',
            startedAt: Date.parse('2026-12-20T14:00:05.000Z'),
            machines: [{ machineId: 'm-1', name: 'mac-mini', status: 'running' }],
            latestOutput: 'line1\nline2',
        });
    });

    it('ignores terminal runs and AI-agent-only runs', () => {
        expect(mapOrchestratorRunToBackgroundTask(makeRun({ status: 'completed' }), machineNames)).toBeNull();
        expect(mapOrchestratorRunToBackgroundTask(makeRun({
            providers: ['claude'],
            tasks: [{ ...makeRun().tasks![0]!, provider: 'claude' }],
        }), machineNames)).toBeNull();
    });

    it('formats transfer prompt JSON into a readable command', () => {
        const transferRun = makeRun({
            title: 'Sync IPA',
            tasks: [{
                ...makeRun().tasks![0]!,
                provider: 'transfer',
                prompt: JSON.stringify({
                    sourceMachineId: 'm-1',
                    sourcePath: '/tmp/app.ipa',
                    targetPath: '/var/www/app.ipa',
                    overwrite: true,
                }),
                workingDirectory: null,
            }],
        });
        const item = mapOrchestratorRunToBackgroundTask(transferRun, machineNames);
        expect(item?.kind).toBe('transfer');
        expect(item?.command).toBe('mac-mini:/tmp/app.ipa → /var/www/app.ipa');
    });

    it('builds deterministic activity signatures independent of key/task order', () => {
        const sigA = buildActivitySignature({ r2: ['t2', 't1'], r1: ['t3'] });
        const sigB = buildActivitySignature({ r1: ['t3'], r2: ['t1', 't2'] });
        expect(sigA).toBe(sigB);
        expect(buildActivitySignature({})).toBe('');
    });

    it('finds the launching tool-call message for a background task runId', () => {
        const tool: ToolCall = {
            name: 'Bash',
            state: 'completed',
            input: { command: 'happy exec --machine m-1 --command "sleep 60" --wait-ms 0' },
            createdAt: 1000,
            startedAt: 1000,
            completedAt: 1001,
            description: null,
            result: { stdout: JSON.stringify({ ok: true, data: { runId: 'run-bg-1', terminal: false } }), stderr: '' },
        };
        const messages: Message[] = [
            { kind: 'tool-call', id: 'msg-exec-1', localId: null, createdAt: 1000, tool, children: [] },
        ];
        expect(findBackgroundTaskMessageTarget(messages, undefined, 'run-bg-1')).toEqual({
            kind: 'message',
            messageId: 'msg-exec-1',
        });
    });

    it('falls back to chained shell commands and collapsed folds when locating a runId', () => {
        const chainedTool: ToolCall = {
            name: 'Bash',
            state: 'completed',
            input: { command: 'cd /srv/app && happy exec --machine m-1 --command "sleep 60" --wait-ms 0' },
            createdAt: 1000,
            startedAt: 1000,
            completedAt: 1001,
            description: null,
            result: { stdout: '{"ok":true,"data":{"runId":"run-chained-1"}}', stderr: '' },
        };
        const messages: Message[] = [
            { kind: 'tool-call', id: 'msg-chained-1', localId: null, createdAt: 1000, tool: chainedTool, children: [] },
        ];
        expect(findBackgroundTaskMessageTarget(messages, undefined, 'run-chained-1')).toEqual({
            kind: 'message',
            messageId: 'msg-chained-1',
        });

        const folds: Record<string, DecryptedSessionFold> = {
            'fold-1': {
                id: 'fold-1',
                fromSeq: 10,
                toSeq: 20,
                anchorSeq: 10,
                visibleSeqs: [20],
                schemaVersion: 1,
                loadStatus: 'idle',
                summary: {
                    v: 1,
                    steps: 2,
                    startedAt: 1000,
                    completedAt: 2000,
                    anchorCreatedAt: 1000,
                    hasAnswer: true,
                    hasVisibleRows: false,
                    delegatedTasks: [{ id: 'run-folded-1', title: 'Folded build' }],
                },
            },
        };
        expect(findBackgroundTaskMessageTarget([], folds, 'run-folded-1')).toEqual({
            kind: 'fold',
            foldId: 'fold-1',
        });
        expect(findBackgroundTaskMessageTarget([], folds, 'run-missing')).toBeNull();
    });
});
