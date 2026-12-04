import { describe, expect, it } from 'vitest';
import type { ToolCall } from '@/sync/typesMessage';
import { resolveToolViewInteraction } from './toolViewInteraction';

function makeTool(overrides: Partial<ToolCall> = {}): ToolCall {
    return {
        name: 'Bash',
        state: 'completed',
        input: { command: 'ls -la' },
        createdAt: 1000,
        startedAt: 1000,
        completedAt: 2000,
        description: null,
        ...overrides,
    };
}

describe('resolveToolViewInteraction', () => {
    it('enables message detail navigation and child sessionId in normal mode', () => {
        const result = resolveToolViewInteraction({
            tool: makeTool(),
            sessionId: 'sess-1',
            messageId: 'msg-1',
            hasCustomOnPress: false,
        });

        expect(result.canOpenMessageDetail).toBe(true);
        expect(result.isPressable).toBe(true);
        expect(result.showMessageDetailButton).toBe(false);
        expect(result.childSessionId).toBe('sess-1');
    });

    it('disables message detail navigation, permission footer, and child sessionId in readOnly mode', () => {
        const result = resolveToolViewInteraction({
            tool: makeTool({
                permission: { id: 'perm-1', status: 'pending' },
            }),
            sessionId: 'sess-1',
            messageId: 'msg-1',
            hasCustomOnPress: false,
            readOnly: true,
        });

        expect(result.canOpenMessageDetail).toBe(false);
        expect(result.isPressable).toBe(false);
        expect(result.showMessageDetailButton).toBe(false);
        expect(result.showPermissionFooter).toBe(false);
        expect(result.childSessionId).toBeUndefined();
    });

    it('disables orchestrator navigation in readOnly mode', () => {
        const tool = makeTool({
            name: 'mcp__happy__orchestrator_submit',
            input: { title: 'Test run' },
            result: JSON.stringify({ data: { runId: 'run-1' } }),
        });

        const normal = resolveToolViewInteraction({
            tool,
            sessionId: 'sess-1',
            messageId: 'msg-1',
            hasCustomOnPress: false,
        });
        expect(normal.orchestratorNavigationTarget).not.toBeNull();
        expect(normal.isPressable).toBe(true);
        expect(normal.showMessageDetailButton).toBe(true);

        const readOnly = resolveToolViewInteraction({
            tool,
            sessionId: 'sess-1',
            messageId: 'msg-1',
            hasCustomOnPress: false,
            readOnly: true,
        });
        expect(readOnly.orchestratorNavigationTarget).toBeNull();
        expect(readOnly.isPressable).toBe(false);
        expect(readOnly.showMessageDetailButton).toBe(false);
    });

    it('keeps standalone preview_html pressable in readOnly mode while hiding the message detail button', () => {
        const tool = makeTool({
            name: 'mcp__happy__preview_html',
            input: { html: '<h1>Hello</h1>', title: 'Preview' },
        });

        const normal = resolveToolViewInteraction({
            tool,
            sessionId: 'sess-1',
            messageId: 'msg-1',
            hasCustomOnPress: false,
        });
        expect(normal.previewHtmlInput).not.toBeNull();
        expect(normal.isPressable).toBe(true);
        expect(normal.showMessageDetailButton).toBe(true);

        const readOnly = resolveToolViewInteraction({
            tool,
            sessionId: 'sess-1',
            messageId: 'msg-1',
            hasCustomOnPress: false,
            readOnly: true,
        });
        expect(readOnly.previewHtmlInput).not.toBeNull();
        expect(readOnly.isPressable).toBe(true);
        expect(readOnly.showMessageDetailButton).toBe(false);
        expect(readOnly.canOpenMessageDetail).toBe(false);
    });
});
