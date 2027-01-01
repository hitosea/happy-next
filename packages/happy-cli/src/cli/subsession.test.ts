import { describe, expect, it } from 'vitest';
import { getRandomBytes } from '@/api/encryption';
import {
    buildPendingApprovalSummary,
    buildSubsessionEnvVars,
    formatSubsessionCallbackPrompt,
    INITIAL_MODEL_MODE_ENV,
    INITIAL_NOTIFICATIONS_MUTED_ENV,
    INITIAL_PERMISSION_MODE_ENV,
    openSubsessionSummary,
    parseSubsessionPermissionModeOption,
    readInitialModelModeEnv,
    readInitialNotificationsMutedEnv,
    readInitialPermissionModeEnv,
    readSubsessionEnv,
    resolveDefaultSubsessionPermissionMode,
    resolveInheritedSubsessionPermissionMode,
    resolveSubsessionPermissionModeForAgent,
    sealSubsessionSummary,
    toInitialSubsessionMetadata,
    validatePermissionModeForAgent,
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
        expect(readInitialPermissionModeEnv({ [INITIAL_PERMISSION_MODE_ENV]: 'full-auto' })).toBe('full-auto');
        expect(readInitialPermissionModeEnv({ [INITIAL_PERMISSION_MODE_ENV]: 'not-a-real-mode' })).toBeNull();
        expect(readInitialPermissionModeEnv({})).toBeNull();

        expect(readInitialModelModeEnv({ [INITIAL_MODEL_MODE_ENV]: '  claude-opus-4-6:high  ' })).toBe('claude-opus-4-6:high');
        expect(readInitialModelModeEnv({ [INITIAL_MODEL_MODE_ENV]: '   ' })).toBeNull();
        expect(readInitialModelModeEnv({ [INITIAL_MODEL_MODE_ENV]: 'x'.repeat(129) })).toBeNull();
        expect(readInitialModelModeEnv({})).toBeNull();

        expect(readInitialNotificationsMutedEnv({ [INITIAL_NOTIFICATIONS_MUTED_ENV]: '1' })).toBe(true);
        expect(readInitialNotificationsMutedEnv({ [INITIAL_NOTIFICATIONS_MUTED_ENV]: 'true' })).toBe(true);
        expect(readInitialNotificationsMutedEnv({ [INITIAL_NOTIFICATIONS_MUTED_ENV]: '0' })).toBe(false);
        expect(readInitialNotificationsMutedEnv({ [INITIAL_NOTIFICATIONS_MUTED_ENV]: 'false' })).toBe(false);
        expect(readInitialNotificationsMutedEnv({ [INITIAL_NOTIFICATIONS_MUTED_ENV]: 'invalid' })).toBeNull();
        expect(readInitialNotificationsMutedEnv({})).toBeNull();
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

    it('inherits parent permission mode with upward-relaxed cross-agent mapping and never escalates default/plan/read-only', () => {
        // Unset or default -> default everywhere
        expect(resolveInheritedSubsessionPermissionMode(null, 'claude')).toBe('default');
        expect(resolveInheritedSubsessionPermissionMode(undefined, 'codex')).toBe('default');
        expect(resolveInheritedSubsessionPermissionMode('default', 'antigravity')).toBe('default');

        // Full-auto tier across all agents
        for (const fullAuto of ['bypassPermissions', 'full-auto', 'yolo']) {
            expect(resolveInheritedSubsessionPermissionMode(fullAuto, 'claude')).toBe('bypassPermissions');
            expect(resolveInheritedSubsessionPermissionMode(fullAuto, 'codex')).toBe('full-auto');
            expect(resolveInheritedSubsessionPermissionMode(fullAuto, 'antigravity')).toBe('yolo');
            expect(resolveInheritedSubsessionPermissionMode(fullAuto, 'gemini')).toBe('yolo');
            expect(resolveInheritedSubsessionPermissionMode(fullAuto, 'deepseek')).toBe('yolo');
            expect(resolveInheritedSubsessionPermissionMode(fullAuto, 'qoder')).toBe('yolo');
            expect(resolveInheritedSubsessionPermissionMode(fullAuto, 'qodercn')).toBe('yolo');
        }

        // Auto / auto-review tier (preserves same-agent on-failure, relaxes missing tiers upward)
        expect(resolveInheritedSubsessionPermissionMode('on-failure', 'codex')).toBe('on-failure');
        expect(resolveInheritedSubsessionPermissionMode('auto', 'claude')).toBe('auto');
        expect(resolveInheritedSubsessionPermissionMode('auto', 'codex')).toBe('full-auto');
        expect(resolveInheritedSubsessionPermissionMode('auto', 'antigravity')).toBe('auto');
        expect(resolveInheritedSubsessionPermissionMode('auto', 'gemini')).toBe('yolo');
        expect(resolveInheritedSubsessionPermissionMode('auto', 'deepseek')).toBe('yolo');
        expect(resolveInheritedSubsessionPermissionMode('auto', 'qoder')).toBe('auto');
        expect(resolveInheritedSubsessionPermissionMode('on-failure', 'claude')).toBe('auto');
        expect(resolveInheritedSubsessionPermissionMode('on-failure', 'gemini')).toBe('yolo');

        // Auto-edit tier (relaxes codex/deepseek upward to full-auto/yolo)
        expect(resolveInheritedSubsessionPermissionMode('acceptEdits', 'claude')).toBe('acceptEdits');
        expect(resolveInheritedSubsessionPermissionMode('acceptEdits', 'codex')).toBe('full-auto');
        expect(resolveInheritedSubsessionPermissionMode('acceptEdits', 'antigravity')).toBe('acceptEdits');
        expect(resolveInheritedSubsessionPermissionMode('acceptEdits', 'gemini')).toBe('auto_edit');
        expect(resolveInheritedSubsessionPermissionMode('acceptEdits', 'deepseek')).toBe('yolo');
        expect(resolveInheritedSubsessionPermissionMode('acceptEdits', 'qoder')).toBe('acceptEdits');
        expect(resolveInheritedSubsessionPermissionMode('auto_edit', 'claude')).toBe('acceptEdits');
        expect(resolveInheritedSubsessionPermissionMode('auto_edit', 'codex')).toBe('full-auto');

        // Plan / read-only tier (never escalates to writable)
        expect(resolveInheritedSubsessionPermissionMode('plan', 'claude')).toBe('plan');
        expect(resolveInheritedSubsessionPermissionMode('plan', 'codex')).toBe('read-only');
        expect(resolveInheritedSubsessionPermissionMode('plan', 'antigravity')).toBe('plan');
        expect(resolveInheritedSubsessionPermissionMode('plan', 'gemini')).toBe('plan');
        expect(resolveInheritedSubsessionPermissionMode('plan', 'deepseek')).toBe('plan');
        expect(resolveInheritedSubsessionPermissionMode('read-only', 'deepseek')).toBe('read-only');
        expect(resolveInheritedSubsessionPermissionMode('read-only', 'claude')).toBe('plan');
        expect(resolveInheritedSubsessionPermissionMode('plan', 'qoder')).toBe('default');
        expect(resolveInheritedSubsessionPermissionMode('read-only', 'qodercn')).toBe('default');
    });

    it('validates explicit permission modes strictly per agent', () => {
        expect(validatePermissionModeForAgent('codex', 'full-auto')).toBe('full-auto');
        expect(validatePermissionModeForAgent('qodercn', 'acceptEdits')).toBe('acceptEdits');
        expect(validatePermissionModeForAgent('claude', 'bypassPermissions')).toBe('bypassPermissions');

        expect(() => validatePermissionModeForAgent('codex', 'bypassPermissions')).toThrow(/Invalid permission mode/);
        try {
            validatePermissionModeForAgent('codex', 'bypassPermissions');
        } catch (err: any) {
            expect(err.code).toBe('invalid_permission_mode');
            expect(err.details.allowedModes).toEqual(['default', 'read-only', 'on-failure', 'full-auto']);
        }
    });

    it('restricts subsession permission modes to empty/default/yolo with binary inheritance and agent translation', () => {
        // parseSubsessionPermissionModeOption accepts omitted, empty string, default, yolo
        expect(parseSubsessionPermissionModeOption(undefined)).toBeUndefined();
        expect(parseSubsessionPermissionModeOption(null)).toBeUndefined();
        expect(parseSubsessionPermissionModeOption('')).toBeUndefined();
        expect(parseSubsessionPermissionModeOption('   ')).toBeUndefined();
        expect(parseSubsessionPermissionModeOption('default')).toBe('default');
        expect(parseSubsessionPermissionModeOption('yolo')).toBe('yolo');

        // Rejects every other value (even agent-specific names like bypassPermissions / full-auto)
        for (const bad of ['bypassPermissions', 'full-auto', 'acceptEdits', 'auto', 'plan', 'read-only', 'on-failure', 'auto_edit']) {
            expect(() => parseSubsessionPermissionModeOption(bad)).toThrow(/Only "default" or "yolo"/);
        }

        // Explicit 'yolo' translates to each agent's real highest permission mode
        expect(resolveSubsessionPermissionModeForAgent('yolo', 'claude', 'default')).toBe('bypassPermissions');
        expect(resolveSubsessionPermissionModeForAgent('yolo', 'codex', 'default')).toBe('full-auto');
        expect(resolveSubsessionPermissionModeForAgent('yolo', 'antigravity', 'default')).toBe('yolo');
        expect(resolveSubsessionPermissionModeForAgent('yolo', 'gemini', 'default')).toBe('yolo');
        expect(resolveSubsessionPermissionModeForAgent('yolo', 'deepseek', 'default')).toBe('yolo');
        expect(resolveSubsessionPermissionModeForAgent('yolo', 'qoder', 'default')).toBe('yolo');
        expect(resolveSubsessionPermissionModeForAgent('yolo', 'qodercn', 'default')).toBe('yolo');

        // Explicit 'default' stays 'default' regardless of parent
        expect(resolveSubsessionPermissionModeForAgent('default', 'claude', 'bypassPermissions')).toBe('default');
        expect(resolveSubsessionPermissionModeForAgent('default', 'codex', 'full-auto')).toBe('default');

        // Omitted / empty -> binary inheritance from parent
        for (const restrictedParent of [undefined, null, '', 'default', 'plan', 'read-only']) {
            expect(resolveSubsessionPermissionModeForAgent(undefined, 'claude', restrictedParent)).toBe('default');
            expect(resolveSubsessionPermissionModeForAgent('', 'codex', restrictedParent)).toBe('default');
            expect(resolveSubsessionPermissionModeForAgent(undefined, 'deepseek', restrictedParent)).toBe('default');
        }
        for (const relaxedParent of ['yolo', 'full-auto', 'bypassPermissions', 'acceptEdits', 'auto', 'auto_edit', 'on-failure']) {
            expect(resolveSubsessionPermissionModeForAgent(undefined, 'claude', relaxedParent)).toBe('bypassPermissions');
            expect(resolveSubsessionPermissionModeForAgent('', 'codex', relaxedParent)).toBe('full-auto');
            expect(resolveSubsessionPermissionModeForAgent(undefined, 'antigravity', relaxedParent)).toBe('yolo');
        }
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

    it('builds concise pending approval summaries and formats awaiting_approval callbacks', () => {
        expect(buildPendingApprovalSummary('Bash', { command: 'rm -rf /tmp/demo' })).toBe('rm -rf /tmp/demo');
        expect(buildPendingApprovalSummary('Write', { file_path: '/tmp/out.txt' })).toBe('/tmp/out.txt');
        expect(buildPendingApprovalSummary('AskUserQuestion', {
            questions: [{ question: 'Proceed with migration?' }],
        })).toBe('Proceed with migration?');

        const key = new Uint8Array(32).fill(9);
        const sealed = sealSubsessionSummary({
            title: 'Apply DB patch',
            pendingApproval: {
                requestId: 'req-42',
                toolName: 'Bash',
                summary: 'yarn prisma migrate deploy',
            },
            flavor: 'codex',
        }, key);

        const opened = openSubsessionSummary(sealed, key);
        expect(opened?.pendingApproval).toEqual({
            requestId: 'req-42',
            toolName: 'Bash',
            summary: 'yarn prisma migrate deploy',
        });

        const prompt = formatSubsessionCallbackPrompt({
            subsessionId: 'sub-9',
            parentSessionId: 'parent-1',
            batchId: null,
            status: 'awaiting_approval',
            sealedSummary: sealed,
            endedAt: '2026-12-12T12:00:00.000Z',
        }, opened);

        expect(prompt).toContain('<subsession-callback subsession_id="sub-9" status="awaiting_approval">');
        expect(prompt).toContain('paused awaiting approval for tool "Bash" (request_id: req-42)');
        expect(prompt).toContain('yarn prisma migrate deploy');
        expect(prompt).toContain('happy subsession approve sub-9 --request-id req-42');
        expect(prompt).toContain('happy subsession deny sub-9 --request-id req-42');
        expect(prompt).toContain('happy subsession permission-mode sub-9 yolo');
        expect(prompt).toContain('Do not poll');

        const sealedAsk = sealSubsessionSummary({
            title: 'Plan review',
            pendingApproval: {
                requestId: 'req-ask-1',
                toolName: 'AskUserQuestion',
                summary: 'Which database?',
            },
            flavor: 'claude',
        }, key);
        const askPrompt = formatSubsessionCallbackPrompt({
            subsessionId: 'sub-10',
            parentSessionId: 'parent-1',
            batchId: null,
            status: 'awaiting_approval',
            sealedSummary: sealedAsk,
            endedAt: '2026-12-12T12:01:00.000Z',
        }, openSubsessionSummary(sealedAsk, key));
        expect(askPrompt).toContain('requires direct user input');
        expect(askPrompt).not.toContain('happy subsession approve');
    });
});
