import { describe, expect, it } from 'vitest';
import { getRandomBytes } from '@/api/encryption';
import {
    buildSubsessionEnvVars,
    formatSubsessionCallbackPrompt,
    openSubsessionSummary,
    readSubsessionEnv,
    resolveDefaultSubsessionPermissionMode,
    sealSubsessionSummary,
    toInitialSubsessionMetadata,
} from './subsession';

describe('subsession helpers', () => {
    it('round-trips subsession environment config and enforces max depth clamp', () => {
        const env = buildSubsessionEnvVars({
            parentSessionId: 'parent-1',
            rootSessionId: 'root-0',
            depth: 2,
            batchId: 'batch-abc',
            batchSize: 3,
        });
        const parsed = readSubsessionEnv(env);
        expect(parsed).toEqual({
            parentSessionId: 'parent-1',
            rootSessionId: 'root-0',
            depth: 2,
            batchId: 'batch-abc',
            batchSize: 3,
        });

        const meta = toInitialSubsessionMetadata(parsed!);
        expect(meta).toMatchObject({
            parentSessionId: 'parent-1',
            rootSessionId: 'root-0',
            depth: 2,
            batchId: 'batch-abc',
            batchSize: 3,
            autoCallback: true,
            status: 'running',
        });

        expect(readSubsessionEnv({})).toBeNull();
    });

    it('resolves the right default autonomous permission mode for every agent', () => {
        expect(resolveDefaultSubsessionPermissionMode('claude')).toBe('bypassPermissions');
        expect(resolveDefaultSubsessionPermissionMode(undefined)).toBe('bypassPermissions');
        expect(resolveDefaultSubsessionPermissionMode('codex')).toBe('full-auto');
        expect(resolveDefaultSubsessionPermissionMode('gemini')).toBe('yolo');
        expect(resolveDefaultSubsessionPermissionMode('antigravity')).toBe('yolo');
        expect(resolveDefaultSubsessionPermissionMode('deepseek')).toBe('yolo');
        expect(resolveDefaultSubsessionPermissionMode('qoder')).toBe('yolo');
        expect(resolveDefaultSubsessionPermissionMode('qodercn')).toBe('yolo');
    });

    it('seals and opens E2EE callback summaries and formats structured callbacks with batch progress', () => {
        const key = getRandomBytes(32);
        const wrongKey = getRandomBytes(32);
        const sealed = sealSubsessionSummary({
            title: 'Refactor auth middleware',
            summary: 'Updated 3 files and all 12 tests passed.',
            flavor: 'codex',
            machineId: 'm-1',
            path: '/workspace/repo',
        }, key);

        expect(openSubsessionSummary(sealed, wrongKey)).toBeNull();
        const opened = openSubsessionSummary(sealed, key);
        expect(opened?.title).toBe('Refactor auth middleware');
        expect(opened?.summary).toContain('12 tests passed');

        const text = formatSubsessionCallbackPrompt({
            subsessionId: 'sub-1',
            parentSessionId: 'parent-1',
            batchId: 'batch-1',
            status: 'completed',
            sealedSummary: sealed,
            endedAt: '2026-12-12T11:00:00.000Z',
            batchProgress: {
                batchId: 'batch-1',
                total: 3,
                completed: 1,
                failed: 0,
                stopped: 0,
                running: 2,
            },
        }, opened);

        expect(text).toContain('<subsession-callback subsession_id="sub-1" status="completed">');
        expect(text).toContain('Batch progress (batch-1): 1/3 finished');
        expect(text).toContain('2 still running');
        expect(text).toContain('Updated 3 files and all 12 tests passed.');
        expect(text).toContain('happy subsession read sub-1');
    });
});
