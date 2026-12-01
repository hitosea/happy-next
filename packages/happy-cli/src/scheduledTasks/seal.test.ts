import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
    createScheduledTaskEnvelopeOpener,
    openScheduledRunResult,
    sealManualTrigger,
    sealScheduledRunResult,
    sealScheduledTask,
} from './seal';
import type { ScheduledTaskDispatchPayload, ScheduledTaskEnvelope } from 'happy-wire';

describe('scheduledTasks seal and opener', () => {
    let tempDir: string;
    let seenFile: string;
    let key: Uint8Array;

    beforeEach(() => {
        tempDir = mkdtempSync(join(tmpdir(), 'happy-sched-seal-'));
        seenFile = join(tempDir, 'seen.json');
        key = randomBytes(32);
    });

    afterEach(() => {
        rmSync(tempDir, { recursive: true, force: true });
    });

    function baseEnvelope(overrides: Partial<ScheduledTaskEnvelope> = {}): ScheduledTaskEnvelope {
        return {
            kind: 'scheduled-task',
            version: 1,
            taskId: 'task_1',
            machineId: 'machine_1',
            schedule: { kind: 'daily', hour: 9, minute: 0 },
            timezone: 'UTC',
            offlinePolicy: 'catch_up',
            offlineGraceSec: 3600,
            title: 'Daily check',
            taskType: 'agent',
            prompt: 'Inspect logs',
            directory: '/repo',
            useWorktree: false,
            agent: 'claude',
            permissionMode: 'auto',
            sessionMode: 'new',
            hideFromMainList: true,
            timeoutSec: 1800,
            ...overrides,
        };
    }

    it('opens a valid scheduled slot once and blocks replay of the same slot', async () => {
        const scheduledIso = '2026-12-01T09:00:00.000Z';
        const nowMs = Date.parse('2026-12-01T09:00:10.000Z');
        const opener = createScheduledTaskEnvelopeOpener({
            loadKey: async () => key,
            machineId: 'machine_1',
            seenFile,
            now: () => nowMs,
        });

        const payload: ScheduledTaskDispatchPayload = {
            runId: 'run_1',
            taskId: 'task_1',
            dispatchToken: 'tok_1',
            triggerType: 'scheduled',
            scheduledFor: scheduledIso,
            sealedPayload: sealScheduledTask(baseEnvelope(), key),
            timeoutSec: 1800,
        };

        const opened = await opener.open(payload);
        expect(opened.prompt).toBe('Inspect logs');

        await expect(opener.open(payload)).rejects.toThrow('already executed');
    });

    it('rejects envelope sealed for a different machine or wrong schedule slot', async () => {
        const opener = createScheduledTaskEnvelopeOpener({
            loadKey: async () => key,
            machineId: 'machine_1',
            seenFile,
            now: () => Date.parse('2026-12-01T10:00:00.000Z'),
        });

        const wrongMachinePayload: ScheduledTaskDispatchPayload = {
            runId: 'run_1',
            taskId: 'task_1',
            dispatchToken: 'tok_1',
            triggerType: 'scheduled',
            scheduledFor: '2026-12-01T09:00:00.000Z',
            sealedPayload: sealScheduledTask(baseEnvelope({ machineId: 'machine_other' }), key),
            timeoutSec: 1800,
        };
        await expect(opener.open(wrongMachinePayload)).rejects.toThrow('different machine');

        const wrongSlotPayload: ScheduledTaskDispatchPayload = {
            runId: 'run_2',
            taskId: 'task_1',
            dispatchToken: 'tok_2',
            triggerType: 'scheduled',
            scheduledFor: '2026-12-01T10:00:00.000Z', // envelope says 09:00 UTC!
            sealedPayload: sealScheduledTask(baseEnvelope(), key),
            timeoutSec: 1800,
        };
        await expect(opener.open(wrongSlotPayload)).rejects.toThrow('does not match sealed schedule');
    });

    it('validates single-use manual trigger seal and rejects expired or reused seals', async () => {
        const nowMs = Date.parse('2026-12-01T12:00:00.000Z');
        const opener = createScheduledTaskEnvelopeOpener({
            loadKey: async () => key,
            machineId: 'machine_1',
            seenFile,
            now: () => nowMs,
        });

        const manualSeal = sealManualTrigger({
            kind: 'scheduled-task-manual',
            sealId: 'seal_abc',
            taskId: 'task_1',
            machineId: 'machine_1',
            createdAt: nowMs - 10_000,
        }, key);

        const payload: ScheduledTaskDispatchPayload = {
            runId: 'run_m1',
            taskId: 'task_1',
            dispatchToken: 'tok_m1',
            triggerType: 'manual',
            scheduledFor: new Date(nowMs).toISOString(),
            sealedPayload: sealScheduledTask(baseEnvelope(), key),
            manualTriggerSeal: manualSeal,
            timeoutSec: 1800,
        };

        await expect(opener.open(payload)).resolves.toMatchObject({ taskId: 'task_1' });
        await expect(opener.open(payload)).rejects.toThrow('already used');
    });

    it('seals and opens run results', () => {
        const sealed = sealScheduledRunResult({
            kind: 'scheduled-run-result',
            taskId: 'task_1',
            runId: 'run_1',
            outputSummary: 'All green',
        }, key);
        const opened = openScheduledRunResult(sealed, key);
        expect(opened).toEqual({
            kind: 'scheduled-run-result',
            taskId: 'task_1',
            runId: 'run_1',
            outputSummary: 'All green',
        });
    });
});
