import { describe, expect, it } from 'vitest';
import type { OrchestratorRunDetail } from '@/sync/apiOrchestrator';
import {
    isOrchestratorExecToolName,
    mergeOrchestratorRunDetailIntoExecResult,
    parseOrchestratorExecResult,
} from './orchestratorExecResult';

describe('isOrchestratorExecToolName', () => {
    it('matches orchestrator_exec under any MCP prefix', () => {
        expect(isOrchestratorExecToolName('mcp__happy__orchestrator_exec')).toBe(true);
        expect(isOrchestratorExecToolName('happy:orchestrator_exec')).toBe(true);
        expect(isOrchestratorExecToolName('orchestrator_exec')).toBe(true);
        expect(isOrchestratorExecToolName('mcp__happy__orchestrator_submit')).toBe(false);
        expect(isOrchestratorExecToolName('mcp__other__my_orchestrator_exec_tool')).toBe(false);
    });
});

describe('parseOrchestratorExecResult', () => {
    it('reads each machine of a result in MCP text content', () => {
        const result = [{
            type: 'text',
            text: JSON.stringify({
                ok: true,
                data: {
                    runId: 'run-1',
                    terminal: false,
                    tasks: [
                        { taskId: 't1', machineId: 'm1', status: 'failed', exitCode: 2, stdout: '', stderr: 'boom\n', errorMessage: 'Command exited with code 2' },
                        { taskId: 't2', machineId: 'm2', status: 'running', exitCode: null, stdout: null, stderr: null, errorMessage: null },
                        { machineId: 'm3', status: 'running' },
                    ],
                },
            }),
        }];
        expect(parseOrchestratorExecResult(result)).toEqual({
            runId: 'run-1',
            terminal: false,
            tasks: [
                { taskId: 't1', machineId: 'm1', status: 'failed', stdout: null, stderr: 'boom\n', errorMessage: 'Command exited with code 2' },
                { taskId: 't2', machineId: 'm2', status: 'running', stdout: null, stderr: null, errorMessage: null },
            ],
        });
    });

    it('returns null for an error result', () => {
        expect(parseOrchestratorExecResult([{ type: 'text', text: 'Error: Failed to run the command' }])).toBeNull();
        expect(parseOrchestratorExecResult({ ok: false, error: 'nope' })).toBeNull();
    });
});

describe('mergeOrchestratorRunDetailIntoExecResult', () => {
    it('updates queued snapshots to live running/completed status and output', () => {
        const initial = {
            runId: 'run-1',
            terminal: false,
            tasks: [
                { taskId: 't1', machineId: 'm1', status: 'queued' as const, stdout: null, stderr: null, errorMessage: null },
            ],
        };
        const liveDetail: OrchestratorRunDetail = {
            runId: 'run-1',
            title: 'sleep 600',
            status: 'completed',
            maxConcurrency: 1,
            controllerSessionId: 's1',
            createdAt: '2027-01-01T00:00:00.000Z',
            updatedAt: '2027-01-01T00:01:00.000Z',
            completedAt: '2027-01-01T00:01:00.000Z',
            cancelRequestedAt: null,
            summary: { total: 1, queued: 0, running: 0, completed: 1, failed: 0, cancelled: 0 },
            tasks: [
                {
                    taskId: 't1',
                    seq: 1,
                    taskKey: null,
                    title: null,
                    status: 'completed',
                    provider: 'shell',
                    model: null,
                    prompt: 'sleep 600',
                    workingDirectory: null,
                    dependsOn: [],
                    retry: { maxAttempts: 1, backoffMs: 0 },
                    nextAttemptAt: null,
                    outputSummary: 'done',
                    outputText: 'done\n',
                    errorCode: null,
                    errorMessage: null,
                    createdAt: '2027-01-01T00:00:00.000Z',
                    updatedAt: '2027-01-01T00:01:00.000Z',
                    executions: [
                        {
                            executionId: 'exec-1',
                            attempt: 1,
                            status: 'completed',
                            machineId: 'm1',
                            provider: 'shell',
                            model: null,
                            childSessionId: null,
                            executionType: 'initial',
                            resumeMessage: null,
                            startedAt: '2027-01-01T00:00:01.000Z',
                            finishedAt: '2027-01-01T00:01:00.000Z',
                            exitCode: 0,
                            signal: null,
                            errorCode: null,
                            errorMessage: null,
                            outputSummary: 'done',
                            outputText: 'done\n',
                            stderrText: null,
                            createdAt: '2027-01-01T00:00:00.000Z',
                            updatedAt: '2027-01-01T00:01:00.000Z',
                        },
                    ],
                },
            ],
        };
        expect(mergeOrchestratorRunDetailIntoExecResult(initial, liveDetail)).toEqual({
            runId: 'run-1',
            terminal: true,
            tasks: [
                { taskId: 't1', machineId: 'm1', status: 'completed', stdout: 'done\n', stderr: null, errorMessage: null },
            ],
        });
    });
});
