import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/ui/logger', () => ({
    logger: {
        debug: vi.fn(),
        debugLargeJson: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
    },
}));

vi.mock('@/modules/common/diffStore', () => ({
    saveDiffRecords: vi.fn(),
}));

import { CodexPermissionHandler } from '@/codex/utils/permissionHandler';
import { GeminiPermissionHandler } from '@/gemini/utils/permissionHandler';
import { AntigravityPermissionHandler } from '@/antigravity/utils/permissionHandler';
import { DeepSeekPermissionHandler } from '@/deepseek/utils/permissionHandler';
import { QoderPermissionHandler } from '@/qoder/utils/permissionHandler';
import { PermissionHandler as ClaudePermissionHandler } from '@/claude/utils/permissionHandler';

function createMockSession() {
    let agentState: any = {};
    const session: any = {
        sessionId: 'sess-test-1',
        rpcHandlerManager: {
            registerHandler: vi.fn(),
        },
        updateAgentState: vi.fn((updater: (state: any) => any) => {
            agentState = updater(agentState);
        }),
        getAgentState: () => agentState,
    };
    const pushClient: any = {
        sendToAllDevices: vi.fn(),
    };
    return { session, pushClient, getAgentState: () => agentState };
}

describe('Auto-approving pending requests on allow-all permission mode switch', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it.each([
        {
            name: 'Codex',
            allowAllMode: 'full-auto' as const,
            expectedDecision: 'approved_for_session',
            create: (s: any, p: any) => new CodexPermissionHandler(s, p),
        },
        {
            name: 'Gemini',
            allowAllMode: 'yolo' as const,
            expectedDecision: 'approved_for_session',
            create: (s: any, p: any) => new GeminiPermissionHandler(s, p),
        },
        {
            name: 'Antigravity',
            allowAllMode: 'yolo' as const,
            expectedDecision: 'approved',
            create: (s: any, p: any) => new AntigravityPermissionHandler(s, p),
        },
        {
            name: 'DeepSeek',
            allowAllMode: 'yolo' as const,
            expectedDecision: 'approved',
            create: (s: any, p: any) => new DeepSeekPermissionHandler(s, p),
        },
        {
            name: 'Qoder',
            allowAllMode: 'yolo' as const,
            expectedDecision: 'approved',
            create: (s: any, p: any) => new QoderPermissionHandler(s, p),
        },
    ])('$name auto-approves pending tool calls but leaves AskUserQuestion & ExitPlanMode pending', async ({
        allowAllMode,
        expectedDecision,
        create,
    }) => {
        const { session, pushClient, getAgentState } = createMockSession();
        const handler = create(session, pushClient);
        handler.setPermissionMode('default');

        const bashPending = handler.handleToolCall('call-bash', 'Bash', { command: 'touch /tmp/a' });
        const askPending = handler.handleToolCall('call-ask', 'AskUserQuestion', { questions: [{ question: 'ok?' }] });
        const planPending = handler.handleToolCall('call-plan', 'ExitPlanMode', { plan: 'step 1' });

        expect(Object.keys(getAgentState().requests ?? {})).toEqual(['call-bash', 'call-ask', 'call-plan']);

        let askResolved = false;
        let planResolved = false;
        void askPending.then(() => { askResolved = true; }, () => {});
        void planPending.then(() => { planResolved = true; }, () => {});

        handler.setPermissionMode(allowAllMode);

        await expect(bashPending).resolves.toEqual({
            decision: expectedDecision,
            mode: allowAllMode,
        });
        await Promise.resolve();

        expect(askResolved).toBe(false);
        expect(planResolved).toBe(false);
        expect(getAgentState().requests?.['call-bash']).toBeUndefined();
        expect(getAgentState().requests?.['call-ask']).toBeDefined();
        expect(getAgentState().requests?.['call-plan']).toBeDefined();
        expect(getAgentState().completedRequests?.['call-bash']).toMatchObject({
            tool: 'Bash',
            status: 'approved',
            decision: expectedDecision,
            mode: allowAllMode,
        });

        // Cleanup remaining pending promises
        handler.cancelRequest('call-ask');
        handler.cancelRequest('call-plan');
        await expect(askPending).rejects.toThrow();
        await expect(planPending).rejects.toThrow();
    });

    it('Claude auto-approves pending Bash calls on switch to bypassPermissions while keeping AskUserQuestion & ExitPlanMode pending', async () => {
        const { session: client, pushClient, getAgentState } = createMockSession();
        const claudeSession: any = {
            path: '/tmp/workspace',
            client,
            api: { push: () => pushClient },
            queue: { unshift: vi.fn() },
        };
        const handler = new ClaudePermissionHandler(claudeSession);

        handler.onMessage({
            type: 'assistant',
            message: {
                role: 'assistant',
                content: [
                    { type: 'tool_use', id: 'tu-bash', name: 'Bash', input: { command: 'echo hi' } },
                    { type: 'tool_use', id: 'tu-ask', name: 'AskUserQuestion', input: { questions: [{ question: 'Pick one' }] } },
                    { type: 'tool_use', id: 'tu-plan', name: 'ExitPlanMode', input: { plan: 'p1' } },
                ],
            },
        } as any);

        const controller = new AbortController();
        const mode: any = { permissionMode: 'default' };
        const bashPending = handler.handleToolCall('Bash', { command: 'echo hi' }, mode, { signal: controller.signal });
        const askPending = handler.handleToolCall('AskUserQuestion', { questions: [{ question: 'Pick one' }] }, mode, { signal: controller.signal });
        const planPending = handler.handleToolCall('ExitPlanMode', { plan: 'p1' }, mode, { signal: controller.signal });

        expect(Object.keys(getAgentState().requests ?? {})).toEqual(['tu-bash', 'tu-ask', 'tu-plan']);

        let askResolved = false;
        let planResolved = false;
        void askPending.then(() => { askResolved = true; }, () => {});
        void planPending.then(() => { planResolved = true; }, () => {});

        handler.handleModeChange('bypassPermissions');

        await expect(bashPending).resolves.toEqual({
            behavior: 'allow',
            updatedInput: { command: 'echo hi' },
        });
        await Promise.resolve();

        expect(askResolved).toBe(false);
        expect(planResolved).toBe(false);
        expect(getAgentState().requests?.['tu-bash']).toBeUndefined();
        expect(getAgentState().requests?.['tu-ask']).toBeDefined();
        expect(getAgentState().requests?.['tu-plan']).toBeDefined();
        expect(getAgentState().completedRequests?.['tu-bash']).toMatchObject({
            tool: 'Bash',
            status: 'approved',
            mode: 'bypassPermissions',
        });

        controller.abort();
        await expect(askPending).rejects.toThrow();
        await expect(planPending).rejects.toThrow();
    });
});
