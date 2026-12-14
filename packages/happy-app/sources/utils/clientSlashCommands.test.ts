import { describe, expect, it, vi } from 'vitest';
import type { AgentModel } from 'happy-wire';
import type { Session } from '@/sync/storageTypes';
import {
    buildNextModelModeForTarget,
    executeClientSlashCommand,
    getClientBuiltInCommands,
    isForkableSessionMetadata,
    matchAgentModel,
    matchReasoningEffort,
    parseClientSlashCommand,
    reconcileSkillBypassOnTextChange,
    shouldBypassClientSlashCommand,
    supportsEffortSlashCommand,
    supportsPlanSlashCommand,
    updateSkillBypassOnSuggestionSelect,
    type ClientSlashCommandContext,
    type ClientSlashCommandStrings,
} from './clientSlashCommands';

const CLAUDE_MODELS: AgentModel[] = [
    {
        code: 'claude-opus-4-6',
        value: 'Opus 4.6',
        efforts: [{ code: 'low' }, { code: 'medium' }, { code: 'high' }, { code: 'max' }],
        defaultEffort: 'medium',
        contextWindows: [200_000, 1_000_000],
        defaultContextWindow: 200_000,
    },
    {
        code: 'claude-opus-4-5',
        value: 'Opus 4.5',
        efforts: [{ code: 'low' }, { code: 'medium' }, { code: 'high' }],
        defaultEffort: 'medium',
    },
    {
        code: 'claude-sonnet-4-6',
        value: 'Sonnet 4.6',
        efforts: [{ code: 'low' }, { code: 'medium' }, { code: 'high' }],
        defaultEffort: 'medium',
    },
    {
        code: 'claude-haiku-4-5-20251001',
        value: 'Haiku 4.5',
    },
];

const GEMINI_MODELS: AgentModel[] = [
    { code: 'gemini-2.5-pro', value: 'Gemini 2.5 Pro' },
    { code: 'gemini-2.5-flash', value: 'Gemini 2.5 Flash' },
];

const TEST_STRINGS: ClientSlashCommandStrings = {
    errorTitle: 'Error',
    forkExtraArgs: 'fork-extra-args',
    forkBusy: 'fork-busy',
    forkNoHistory: 'fork-no-history',
    renameUnavailable: 'rename-unavailable',
    renameFailed: 'rename-failed',
    renamed: (title) => `renamed:${title}`,
    planSwitched: 'plan-switched',
    defaultSwitched: 'default-switched',
    modelSwitched: (label) => `model:${label}`,
    modelSwitchedDefault: 'model:default',
    modelAmbiguous: (query, options) => `model-ambiguous:${query}:${options}`,
    modelNotFound: (query, options) => `model-not-found:${query}:${options ?? ''}`,
    modelListUnavailable: 'model-list-unavailable',
    effortSwitched: (label) => `effort:${label}`,
    effortUnsupported: 'effort-unsupported',
    effortSelectModelFirst: 'effort-select-model-first',
    effortAmbiguous: (query, options) => `effort-ambiguous:${query}:${options}`,
    effortNotFound: (query, options) => `effort-not-found:${query}:${options}`,
};

function makeSession(overrides: Partial<Session> = {}): Session {
    return {
        id: 'sess-1',
        seq: 1,
        createdAt: 1000,
        updatedAt: 2000,
        active: true,
        activeAt: 2000,
        metadata: {
            path: '/repo',
            host: 'mac',
            machineId: 'm-1',
            flavor: 'claude',
            claudeSessionId: 'claude-1',
            ...(overrides.metadata ?? {}),
        },
        metadataVersion: 1,
        agentState: null,
        agentStateVersion: 1,
        thinking: false,
        thinkingAt: 0,
        presence: 'online',
        permissionMode: 'default',
        modelMode: 'claude-opus-4-6:medium',
        ...overrides,
    };
}

function makeContext(overrides: Partial<ClientSlashCommandContext> = {}): ClientSlashCommandContext {
    return {
        text: '',
        session: makeSession(),
        messagesLoaded: true,
        messageCount: 2,
        isTurnRunning: false,
        isForking: false,
        canFork: true,
        agentModels: CLAUDE_MODELS,
        rememberedModelMode: undefined,
        reportedContextWindow: null,
        skillBypass: null,
        strings: TEST_STRINGS,
        onOpenDuplicateSheet: vi.fn(),
        onForkLatest: vi.fn(),
        onOpenRenameModal: vi.fn(),
        onRenameSession: vi.fn().mockResolvedValue(undefined),
        onUpdatePermissionMode: vi.fn(),
        onUpdateModelMode: vi.fn(),
        onOpenModelPicker: vi.fn(),
        onRefreshModels: vi.fn(),
        onAlert: vi.fn(),
        onToast: vi.fn(),
        ...overrides,
    };
}

describe('parseClientSlashCommand', () => {
    it('parses bare and parameterized commands case-insensitively', () => {
        expect(parseClientSlashCommand('/fork')).toEqual({ name: 'fork', rawName: 'fork', arg: '', hasArg: false });
        expect(parseClientSlashCommand('  /RENAME  New Title  ')).toEqual({
            name: 'rename',
            rawName: 'RENAME',
            arg: 'New Title',
            hasArg: true,
        });
        expect(parseClientSlashCommand('/plan off')).toEqual({ name: 'plan', rawName: 'plan', arg: 'off', hasArg: true });
        expect(parseClientSlashCommand('/model sonnet 4.6')).toEqual({
            name: 'model',
            rawName: 'model',
            arg: 'sonnet 4.6',
            hasArg: true,
        });
    });

    it('does not match prefixes like /planner or plugin-scoped names like /plugin:plan', () => {
        expect(parseClientSlashCommand('/planner')).toBeNull();
        expect(parseClientSlashCommand('/plugin:plan')).toBeNull();
        expect(parseClientSlashCommand('hello /fork')).toBeNull();
    });
});

describe('visibility across all 7 agents', () => {
    it('supports /fork and /duplicate across all 7 agents via session IDs or flavor fallback', () => {
        const cases = [
            { flavor: 'claude' },
            { claudeSessionId: 'c1' },
            { flavor: 'codex' },
            { codexSessionId: 'x1' },
            { flavor: 'gemini' },
            { flavor: 'antigravity' },
            { antigravitySessionId: 'a1' },
            { flavor: 'deepseek' },
            { deepseekSessionId: 'd1' },
            { flavor: 'qoder' },
            { flavor: 'qoder', qoderBuild: 'cn' as const },
            { flavor: 'qodercn' },
            { qoderSessionId: 'q1' },
        ];
        for (const meta of cases) {
            expect(isForkableSessionMetadata({ path: '/repo', host: 'h', ...meta })).toBe(true);
            const names = getClientBuiltInCommands(makeSession({ metadata: { path: '/repo', host: 'h', ...meta } })).map((c) => c.command);
            expect(names).toContain('fork');
            expect(names).toContain('duplicate');
            expect(names).toContain('rename');
            expect(names).toContain('default');
            expect(names).toContain('model');
        }
    });

    it('dynamically exposes /plan only for agents with plan mode in happy-wire', () => {
        expect(supportsPlanSlashCommand('claude')).toBe(true);
        expect(supportsPlanSlashCommand('gemini')).toBe(true);
        expect(supportsPlanSlashCommand('antigravity')).toBe(true);
        expect(supportsPlanSlashCommand('deepseek')).toBe(true);
        expect(supportsPlanSlashCommand('codex')).toBe(false);
        expect(supportsPlanSlashCommand('qoder')).toBe(false);
        expect(supportsPlanSlashCommand('qodercn')).toBe(false);
    });

    it('dynamically exposes /effort only when the active model declares efforts metadata', () => {
        const claudeWithEfforts = makeSession({ modelMode: 'claude-opus-4-6:medium' });
        expect(supportsEffortSlashCommand(claudeWithEfforts, CLAUDE_MODELS)).toBe(true);
        expect(getClientBuiltInCommands(claudeWithEfforts, CLAUDE_MODELS).map((c) => c.command)).toContain('effort');

        const claudeHaikuNoEfforts = makeSession({ modelMode: 'claude-haiku-4-5-20251001' });
        expect(supportsEffortSlashCommand(claudeHaikuNoEfforts, CLAUDE_MODELS)).toBe(false);
        expect(getClientBuiltInCommands(claudeHaikuNoEfforts, CLAUDE_MODELS).map((c) => c.command)).not.toContain('effort');

        const geminiSession = makeSession({
            metadata: { path: '/repo', host: 'h', flavor: 'gemini', currentModelCode: 'gemini-2.5-pro' },
            modelMode: 'gemini-2.5-pro',
        });
        expect(supportsEffortSlashCommand(geminiSession, GEMINI_MODELS)).toBe(false);
        expect(getClientBuiltInCommands(geminiSession, GEMINI_MODELS).map((c) => c.command)).not.toContain('effort');
    });
});

describe('same-name skill bypass state machine', () => {
    it('records bypass when selecting a non-built-in skill and clears on divergence', () => {
        const bypass = updateSkillBypassOnSuggestionSelect({
            text: '/plan',
            bypassClientSlashCommand: true,
            kind: 'skill',
            scope: 'REPO',
        });
        expect(bypass).toEqual({ command: 'plan' });
        expect(shouldBypassClientSlashCommand('/plan refactor auth', bypass)).toBe(true);
        expect(reconcileSkillBypassOnTextChange(bypass, '/plan refactor auth')).toEqual({ command: 'plan' });
        expect(reconcileSkillBypassOnTextChange(bypass, '/pl')).toBeNull();
        expect(reconcileSkillBypassOnTextChange(bypass, '/fork')).toBeNull();
    });

    it('does not set bypass when selecting a built-in SYSTEM command', () => {
        expect(updateSkillBypassOnSuggestionSelect({
            text: '/plan',
            kind: 'command',
            scope: 'SYSTEM',
        })).toBeNull();
    });

    it('skips client slash interception when same-name skill bypass is active', async () => {
        const ctx = makeContext({
            text: '/plan run repo planning skill',
            skillBypass: { command: 'plan' },
        });
        const outcome = await executeClientSlashCommand(ctx);
        expect(outcome).toEqual({ handled: false });
        expect(ctx.onUpdatePermissionMode).not.toHaveBeenCalled();
    });
});

describe('model & effort fuzzy matching', () => {
    it('matches models by exact ID, undated ID, display name, short name, and CLI default', () => {
        expect(matchAgentModel(CLAUDE_MODELS, 'claude-opus-4-6')).toEqual({
            status: 'matched',
            isDefault: false,
            model: CLAUDE_MODELS[0],
        });
        expect(matchAgentModel(CLAUDE_MODELS, 'claude-haiku-4-5')).toEqual({
            status: 'matched',
            isDefault: false,
            model: CLAUDE_MODELS[3],
        });
        expect(matchAgentModel(CLAUDE_MODELS, 'SONNET 4.6')).toEqual({
            status: 'matched',
            isDefault: false,
            model: CLAUDE_MODELS[2],
        });
        expect(matchAgentModel(CLAUDE_MODELS, 'sonnet')).toEqual({
            status: 'matched',
            isDefault: false,
            model: CLAUDE_MODELS[2],
        });
        expect(matchAgentModel(CLAUDE_MODELS, 'sonnet46')).toEqual({
            status: 'matched',
            isDefault: false,
            model: CLAUDE_MODELS[2],
        });
        expect(matchAgentModel(CLAUDE_MODELS, 'default')).toEqual({
            status: 'matched',
            isDefault: true,
            model: null,
        });
    });

    it('detects ambiguous and missing model queries', () => {
        const ambiguous = matchAgentModel(CLAUDE_MODELS, 'opus');
        expect(ambiguous.status).toBe('ambiguous');
        if (ambiguous.status === 'ambiguous') {
            expect(ambiguous.candidates.map((m) => m.code)).toEqual(['claude-opus-4-6', 'claude-opus-4-5']);
        }
        expect(matchAgentModel(CLAUDE_MODELS, 'nonexistent')).toEqual({ status: 'not_found' });
    });

    it('preserves compatible effort and context window when switching models', () => {
        expect(buildNextModelModeForTarget(CLAUDE_MODELS[2], 'claude-opus-4-6:high@1000000', 'claude')).toBe('claude-sonnet-4-6:high');
        expect(buildNextModelModeForTarget(CLAUDE_MODELS[0], 'claude-sonnet-4-6:high', 'claude')).toBe('claude-opus-4-6:high');
        expect(buildNextModelModeForTarget(CLAUDE_MODELS[3], 'claude-opus-4-6:max', 'claude')).toBe('claude-haiku-4-5-20251001');
    });

    it('matches reasoning efforts by code, label, or unambiguous prefix', () => {
        const efforts = [{ code: 'low' }, { code: 'medium' }, { code: 'high' }, { code: 'max' }];
        expect(matchReasoningEffort(efforts, 'HIGH')).toEqual({ status: 'matched', effort: { code: 'high' } });
        expect(matchReasoningEffort(efforts, 'h')).toEqual({ status: 'matched', effort: { code: 'high' } });
        expect(matchReasoningEffort(efforts, 'm').status).toBe('ambiguous');
        expect(matchReasoningEffort(efforts, 'ultra')).toEqual({ status: 'not_found' });
    });
});

describe('executeClientSlashCommand', () => {
    it('handles /fork happy path and guards busy, no-history, and extra-args without discarding draft', async () => {
        const okCtx = makeContext({ text: '/fork' });
        expect(await executeClientSlashCommand(okCtx)).toEqual({ handled: true, clearDraft: true });
        expect(okCtx.onForkLatest).toHaveBeenCalledTimes(1);

        const extraArgsCtx = makeContext({ text: '/fork branch-name' });
        expect(await executeClientSlashCommand(extraArgsCtx)).toEqual({ handled: true, clearDraft: false });
        expect(extraArgsCtx.onForkLatest).not.toHaveBeenCalled();
        expect(extraArgsCtx.onAlert).toHaveBeenCalledWith('Error', 'fork-extra-args');

        const busyCtx = makeContext({ text: '/fork', isTurnRunning: true });
        expect(await executeClientSlashCommand(busyCtx)).toEqual({ handled: true, clearDraft: false });
        expect(busyCtx.onAlert).toHaveBeenCalledWith('Error', 'fork-busy');

        const emptyCtx = makeContext({ text: '/fork', messageCount: 0 });
        expect(await executeClientSlashCommand(emptyCtx)).toEqual({ handled: true, clearDraft: false });
        expect(emptyCtx.onAlert).toHaveBeenCalledWith('Error', 'fork-no-history');
    });

    it('handles bare /rename and parameterized /rename <title>', async () => {
        const bareCtx = makeContext({ text: '/rename' });
        expect(await executeClientSlashCommand(bareCtx)).toEqual({ handled: true, clearDraft: true });
        expect(bareCtx.onOpenRenameModal).toHaveBeenCalledTimes(1);

        const argCtx = makeContext({ text: '/rename Fix auth race condition' });
        expect(await executeClientSlashCommand(argCtx)).toEqual({ handled: true, clearDraft: true });
        expect(argCtx.onRenameSession).toHaveBeenCalledWith('Fix auth race condition');
        expect(argCtx.onToast).toHaveBeenCalledWith('renamed:Fix auth race condition');

        const failCtx = makeContext({
            text: '/rename Broken',
            onRenameSession: vi.fn().mockRejectedValue(new Error('network down')),
        });
        expect(await executeClientSlashCommand(failCtx)).toEqual({ handled: true, clearDraft: false });
        expect(failCtx.onAlert).toHaveBeenCalledWith('Error', 'network down');
    });

    it('handles /plan, /plan off, /plan <prompt>, and /default', async () => {
        const barePlan = makeContext({ text: '/plan' });
        expect(await executeClientSlashCommand(barePlan)).toEqual({ handled: true, clearDraft: true });
        expect(barePlan.onUpdatePermissionMode).toHaveBeenCalledWith('plan');

        const planOff = makeContext({ text: '/plan OFF' });
        expect(await executeClientSlashCommand(planOff)).toEqual({ handled: true, clearDraft: true });
        expect(planOff.onUpdatePermissionMode).toHaveBeenCalledWith('default');

        const planPrompt = makeContext({ text: '/plan design the migration' });
        expect(await executeClientSlashCommand(planPrompt)).toEqual({
            handled: true,
            clearDraft: false,
            forwardMessage: 'design the migration',
        });
        expect(planPrompt.onUpdatePermissionMode).toHaveBeenCalledWith('plan');

        const codexPlan = makeContext({
            text: '/plan',
            session: makeSession({ metadata: { path: '/repo', host: 'h', flavor: 'codex', codexSessionId: 'x1' } }),
        });
        expect(await executeClientSlashCommand(codexPlan)).toEqual({ handled: false });

        const bareDefault = makeContext({ text: '/default' });
        expect(await executeClientSlashCommand(bareDefault)).toEqual({ handled: true, clearDraft: true });
        expect(bareDefault.onUpdatePermissionMode).toHaveBeenCalledWith('default');
    });

    it('handles /model and /effort (bare picker, unique match, ambiguous/not-found preserving draft)', async () => {
        const bareModel = makeContext({ text: '/model' });
        expect(await executeClientSlashCommand(bareModel)).toEqual({ handled: true, clearDraft: true });
        expect(bareModel.onOpenModelPicker).toHaveBeenCalledTimes(1);

        const uniqueModel = makeContext({ text: '/model sonnet' });
        expect(await executeClientSlashCommand(uniqueModel)).toEqual({ handled: true, clearDraft: true });
        expect(uniqueModel.onUpdateModelMode).toHaveBeenCalledWith('claude-sonnet-4-6:medium');

        const ambiguousModel = makeContext({ text: '/model opus' });
        expect(await executeClientSlashCommand(ambiguousModel)).toEqual({ handled: true, clearDraft: false });
        expect(ambiguousModel.onUpdateModelMode).not.toHaveBeenCalled();
        expect(ambiguousModel.onAlert).toHaveBeenCalledTimes(1);

        const bareEffort = makeContext({ text: '/effort' });
        expect(await executeClientSlashCommand(bareEffort)).toEqual({ handled: true, clearDraft: true });
        expect(bareEffort.onOpenModelPicker).toHaveBeenCalledTimes(1);

        const uniqueEffort = makeContext({ text: '/effort high' });
        expect(await executeClientSlashCommand(uniqueEffort)).toEqual({ handled: true, clearDraft: true });
        expect(uniqueEffort.onUpdateModelMode).toHaveBeenCalledWith('claude-opus-4-6:high');

        const geminiEffort = makeContext({
            text: '/effort high',
            session: makeSession({
                metadata: { path: '/repo', host: 'h', flavor: 'gemini', currentModelCode: 'gemini-2.5-pro' },
                modelMode: 'gemini-2.5-pro',
            }),
            agentModels: GEMINI_MODELS,
        });
        expect(await executeClientSlashCommand(geminiEffort)).toEqual({ handled: true, clearDraft: false });
        expect(geminiEffort.onAlert).toHaveBeenCalledWith('Error', 'effort-unsupported');
    });

    it('handles /resume, /sessions, and /context across all agents', async () => {
        const onOpenHistory = vi.fn();
        const onOpenContextDiagnostics = vi.fn();

        const resumeCtx = makeContext({ text: '/resume auth fix', onOpenHistory });
        expect(await executeClientSlashCommand(resumeCtx)).toEqual({ handled: true, clearDraft: true });
        expect(onOpenHistory).toHaveBeenCalledWith({ search: 'auth fix' });

        const sessionsCtx = makeContext({ text: '/sessions', onOpenHistory });
        expect(await executeClientSlashCommand(sessionsCtx)).toEqual({ handled: true, clearDraft: true });
        expect(onOpenHistory).toHaveBeenLastCalledWith({ search: undefined });

        const contextCtx = makeContext({ text: '/context', onOpenContextDiagnostics });
        expect(await executeClientSlashCommand(contextCtx)).toEqual({ handled: true, clearDraft: true });
        expect(onOpenContextDiagnostics).toHaveBeenCalledTimes(1);
    });
});
