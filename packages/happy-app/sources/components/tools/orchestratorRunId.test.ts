import { describe, expect, it } from 'vitest';
import { extractOrchestratorSubmitRunId, getOrchestratorToolNavigationTarget } from './orchestratorRunId';
import { asVirtualHappyPlatformTool } from './happyCliToolAdapter';
import { extractShellContentText, parseMcpResult } from './parseMcpResult';
import { formatToolOutputContent } from './toolOutputContent';
import { ToolCall } from '@/sync/typesMessage';

function createTool(overrides: Partial<ToolCall>): ToolCall {
    return {
        name: 'mcp__happy__orchestrator_submit',
        state: 'completed',
        input: {},
        createdAt: 0,
        startedAt: 0,
        completedAt: 0,
        description: null,
        ...overrides,
    };
}

describe('extractOrchestratorSubmitRunId', () => {
    it('returns null for non-orchestrator_submit tools', () => {
        const tool = createTool({ name: 'mcp__happy__orchestrator_pend' });
        expect(extractOrchestratorSubmitRunId(tool)).toBeNull();
    });

    it('extracts runId from plain object result', () => {
        const tool = createTool({ result: { data: { runId: 'run-123' } } });
        expect(extractOrchestratorSubmitRunId(tool)).toBe('run-123');
    });

    it('extracts runId from json text array result', () => {
        const tool = createTool({
            result: [{ type: 'text', text: JSON.stringify({ data: { runId: 'run-456' } }) }],
        });
        expect(extractOrchestratorSubmitRunId(tool)).toBe('run-456');
    });

    it('returns null when runId is missing', () => {
        const tool = createTool({ result: { data: { status: 'running' } } });
        expect(extractOrchestratorSubmitRunId(tool)).toBeNull();
    });

    it('extracts the run a orchestrator_exec call started', () => {
        const tool = createTool({ name: 'mcp__happy__orchestrator_exec', result: { data: { runId: 'run-exec', terminal: false } } });
        expect(extractOrchestratorSubmitRunId(tool)).toBe('run-exec');
    });
});

describe('getOrchestratorToolNavigationTarget', () => {
    it.each([
        'orchestrator_submit',
        'mcp__happy__orchestrator_submit',
        'mcp:happy:orchestrator_submit',
    ])('routes %s result to its run', (name) => {
        expect(getOrchestratorToolNavigationTarget(createTool({
            name,
            input: { title: 'Run title' },
            result: { data: { runId: 'run-submit' } },
        }))).toEqual({ type: 'run', runId: 'run-submit', title: 'Run title' });
    });

    it.each(['orchestrator_pend', 'orchestrator_cancel'])('routes %s input to its run', (name) => {
        expect(getOrchestratorToolNavigationTarget(createTool({
            name: `mcp__happy__${name}`,
            input: { runId: 'run-input' },
        }))).toEqual({ type: 'run', runId: 'run-input', title: null });
    });

    it('routes send_message result to its run', () => {
        expect(getOrchestratorToolNavigationTarget(createTool({
            name: 'mcp__happy__orchestrator_send_message',
            input: { taskId: 'task-1' },
            result: [{ type: 'text', text: JSON.stringify({ data: { runId: 'run-message' } }) }],
        }))).toEqual({ type: 'run', runId: 'run-message', title: null });
    });

    it('routes orchestrator_exec to its run, named after the command unless titled', () => {
        const result = { data: { runId: 'run-exec' } };
        expect(getOrchestratorToolNavigationTarget(createTool({
            name: 'mcp__happy__orchestrator_exec',
            input: { command: '  df -h\nuptime', allOnline: true },
            result,
        }))).toEqual({ type: 'run', runId: 'run-exec', title: '$ df -h' });
        expect(getOrchestratorToolNavigationTarget(createTool({
            name: 'mcp__happy__orchestrator_exec',
            input: { command: 'df -h', title: 'Disk check' },
            result,
        }))).toEqual({ type: 'run', runId: 'run-exec', title: 'Disk check' });
    });

    it('routes list to the orchestrator list', () => {
        expect(getOrchestratorToolNavigationTarget(createTool({
            name: 'mcp:happy:orchestrator_list',
        }))).toEqual({ type: 'list' });
    });

    it('keeps get_context and missing run ids on message detail', () => {
        expect(getOrchestratorToolNavigationTarget(createTool({
            name: 'mcp__happy__orchestrator_get_context',
        }))).toBeNull();
        expect(getOrchestratorToolNavigationTarget(createTool({
            name: 'mcp__happy__orchestrator_submit',
            result: { data: {} },
        }))).toBeNull();
    });

    it('adapts Bash / CodexBash `happy orch` and `happy schedule` CLI invocations into native cards and navigation targets', () => {
        const cliSubmit = createTool({
            name: 'Bash',
            input: { command: 'happy orch submit --title "Parallel review" --input-file /tmp/plan.json' },
            result: { stdout: JSON.stringify({ ok: true, data: { runId: 'run-cli-1', title: 'Parallel review' } }), stderr: '' },
        });
        expect(extractOrchestratorSubmitRunId(cliSubmit)).toBe('run-cli-1');
        expect(getOrchestratorToolNavigationTarget(cliSubmit)).toEqual({
            type: 'run',
            runId: 'run-cli-1',
            title: 'Parallel review',
        });

        const codexExec = createTool({
            name: 'CodexBash',
            input: { command: ['/bin/bash', '-lc', 'happy orch exec --command "df -h" --all-online'] },
            result: JSON.stringify({ ok: true, data: { runId: 'run-cli-exec' } }),
        });
        expect(extractOrchestratorSubmitRunId(codexExec)).toBe('run-cli-exec');
        expect(getOrchestratorToolNavigationTarget(codexExec)).toEqual({
            type: 'run',
            runId: 'run-cli-exec',
            title: '$ df -h',
        });

        const cliPend = createTool({
            name: 'execute',
            input: { command: 'happy orch pend run-cli-2' },
        });
        expect(getOrchestratorToolNavigationTarget(cliPend)).toEqual({
            type: 'run',
            runId: 'run-cli-2',
            title: null,
        });

        const cliList = createTool({
            name: 'Bash',
            input: { command: 'happy orch list --json' },
        });
        expect(getOrchestratorToolNavigationTarget(cliList)).toEqual({ type: 'list' });

        const cliSchedule = createTool({
            name: 'Bash',
            input: { command: 'happy schedule create --title "Daily backup" --schedule-kind daily --hour 9 --minute 0' },
        });
        const virtualSched = asVirtualHappyPlatformTool(cliSchedule);
        expect(virtualSched?.name).toBe('mcp__happy__scheduled_task_create');
        expect(virtualSched?.input?.title).toBe('Daily backup');

        const cliSessionRead = createTool({
            name: 'Bash',
            input: { command: 'happy session read sess-other-1 --limit 10' },
            result: { stdout: JSON.stringify({ ok: true, data: { sessionId: 'sess-other-1', title: 'Frontend Debug' } }), stderr: '' },
        });
        const virtualSessionRead = asVirtualHappyPlatformTool(cliSessionRead);
        expect(virtualSessionRead?.name).toBe('mcp__happy__session_read');
        expect(virtualSessionRead?.input?.sessionId).toBe('sess-other-1');
        expect(virtualSessionRead?.input?.title).toBe('Frontend Debug');

        const cliSessionSend = createTool({
            name: 'CodexBash',
            input: { command: ['/bin/bash', '-lc', 'happy session send sess-other-2 --message "Check logs"'] },
        });
        const virtualSessionSend = asVirtualHappyPlatformTool(cliSessionSend);
        expect(virtualSessionSend?.name).toBe('mcp__happy__session_send');
        expect(virtualSessionSend?.input?.sessionId).toBe('sess-other-2');

        // Help or chained bash commands stay plain Bash
        expect(asVirtualHappyPlatformTool(createTool({
            name: 'Bash',
            input: { command: 'happy orch submit --help' },
        }))).toBeNull();
        expect(asVirtualHappyPlatformTool(createTool({
            name: 'Bash',
            input: { command: 'happy orch list && echo done' },
        }))).toBeNull();
    });

    it('unwraps Antigravity content-array shell envelopes for both MCP JSON parsing and command output', () => {
        const antigravityResult = {
            content: [
                {
                    text: 'Command exited with code 0.\n\nCommand output:\n{"ok":true,"data":{"currentSessionId":"s1","sessions":[{"sessionId":"s2","title":"Peer"}]}}',
                },
            ],
        };

        expect(parseMcpResult(antigravityResult)).toEqual({
            ok: true,
            data: {
                currentSessionId: 's1',
                sessions: [{ sessionId: 's2', title: 'Peer' }],
            },
        });
        expect(extractShellContentText(antigravityResult)).toContain('Command exited with code 0.');
        expect(formatToolOutputContent({
            toolName: 'Bash',
            toolInput: { command: 'happy session list --include-self --limit 3' },
            result: antigravityResult,
            kind: 'command',
        })).toEqual({
            kind: 'command',
            command: 'happy session list --include-self --limit 3',
            stdout: expect.stringContaining('"currentSessionId":"s1"'),
            stderr: null,
            error: null,
        });

        const virtualList = asVirtualHappyPlatformTool(createTool({
            name: 'Bash',
            input: { command: 'happy session list --include-self --limit 3' },
            result: antigravityResult,
        }));
        expect(virtualList?.name).toBe('mcp__happy__session_list');
        expect(virtualList?.input).toEqual({ includeSelf: true, limit: 3 });
    });
});
