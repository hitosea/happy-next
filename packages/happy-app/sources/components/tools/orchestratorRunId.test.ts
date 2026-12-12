import { describe, expect, it } from 'vitest';
import { extractOrchestratorSubmitRunId, getOrchestratorToolNavigationTarget, isLegacyOrchestratorTool } from './orchestratorRunId';
import { asVirtualHappyPlatformTool, extractSubsessionToolIds } from './happyCliToolAdapter';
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
    it('disables /orchestrator navigation for all legacy orchestrator tools while keeping exec/context/subsession navigable via message detail', () => {
        for (const name of [
            'orchestrator_submit',
            'mcp__happy__orchestrator_submit',
            'mcp:happy:orchestrator_submit',
            'mcp__happy__orchestrator_pend',
            'mcp__happy__orchestrator_cancel',
            'mcp__happy__orchestrator_send_message',
            'mcp:happy:orchestrator_list',
        ]) {
            const tool = createTool({
                name,
                input: { title: 'Run title', runId: 'run-input', taskId: 'task-1' },
                result: { data: { runId: 'run-submit' } },
            });
            expect(isLegacyOrchestratorTool(tool), name).toBe(true);
            expect(getOrchestratorToolNavigationTarget(tool), name).toBeNull();
        }

        // `happy context`, `happy exec`, `happy transfer` are NOT legacy-blocked
        expect(isLegacyOrchestratorTool(createTool({ name: 'mcp__happy__orchestrator_get_context' }))).toBe(false);
        expect(isLegacyOrchestratorTool(createTool({ name: 'mcp__happy__orchestrator_exec' }))).toBe(false);
        expect(isLegacyOrchestratorTool(createTool({ name: 'mcp__happy__orchestrator_transfer' }))).toBe(false);
    });

    it('adapts Bash / CodexBash platform CLI invocations into native cards', () => {
        const cliSubmit = createTool({
            name: 'Bash',
            input: { command: 'happy orch submit --title "Parallel review" --input-file /tmp/plan.json' },
            result: { stdout: JSON.stringify({ ok: true, data: { runId: 'run-cli-1', title: 'Parallel review' } }), stderr: '' },
        });
        expect(extractOrchestratorSubmitRunId(cliSubmit)).toBe('run-cli-1');
        expect(isLegacyOrchestratorTool(cliSubmit)).toBe(true);
        expect(getOrchestratorToolNavigationTarget(cliSubmit)).toBeNull();

        const codexExec = createTool({
            name: 'CodexBash',
            input: { command: ['/bin/bash', '-lc', 'happy orch exec --command "df -h" --all-online'] },
            result: JSON.stringify({ ok: true, data: { runId: 'run-cli-exec' } }),
        });
        expect(extractOrchestratorSubmitRunId(codexExec)).toBe('run-cli-exec');
        expect(isLegacyOrchestratorTool(codexExec)).toBe(false);
        expect(getOrchestratorToolNavigationTarget(codexExec)).toBeNull();

        const cliPend = createTool({
            name: 'execute',
            input: { command: 'happy orch pend run-cli-2' },
        });
        expect(isLegacyOrchestratorTool(cliPend)).toBe(true);
        expect(getOrchestratorToolNavigationTarget(cliPend)).toBeNull();

        const cliList = createTool({
            name: 'Bash',
            input: { command: 'happy orch list --json' },
        });
        expect(isLegacyOrchestratorTool(cliList)).toBe(true);
        expect(getOrchestratorToolNavigationTarget(cliList)).toBeNull();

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

        // Top-level shared commands (`happy context`, `happy exec`, `happy transfer`)
        const virtualContext = asVirtualHappyPlatformTool(createTool({
            name: 'Bash',
            input: { command: 'happy context --pretty' },
            result: { stdout: JSON.stringify({ ok: true, data: { machines: [] } }), stderr: '' },
        }));
        expect(virtualContext?.name).toBe('mcp__happy__orchestrator_get_context');

        const virtualExec = asVirtualHappyPlatformTool(createTool({
            name: 'Bash',
            input: { command: 'happy exec --command "uptime" --all-online --title "Uptime check"' },
            result: { stdout: JSON.stringify({ ok: true, data: { runId: 'run-exec-top' } }), stderr: '' },
        }));
        expect(virtualExec?.name).toBe('mcp__happy__orchestrator_exec');
        expect(virtualExec?.input).toEqual({ command: 'uptime', title: 'Uptime check' });

        const virtualTransfer = asVirtualHappyPlatformTool(createTool({
            name: 'Bash',
            input: { command: 'happy transfer --from-machine current --from-path /a.txt --to-machine m2 --to-path /b.txt' },
            result: { stdout: JSON.stringify({ ok: true, data: { runId: 'run-transfer-top' } }), stderr: '' },
        }));
        expect(virtualTransfer?.name).toBe('mcp__happy__orchestrator_transfer');
        expect(virtualTransfer?.input).toEqual({ fromPath: '/a.txt', toPath: '/b.txt' });

        // First-class subsession CLI commands (`happy subsession ...`)
        const subCreateTool = createTool({
            name: 'Bash',
            input: { command: 'happy subsession create --title "Audit API" --prompt "Check routes" --use-worktree' },
            result: {
                stdout: JSON.stringify({
                    ok: true,
                    data: {
                        parentSessionId: 'p-1',
                        batchId: null,
                        subsessions: [{ sessionId: 'sub-42', title: 'Audit API' }],
                    },
                }),
                stderr: '',
            },
        });
        const virtualSubCreate = asVirtualHappyPlatformTool(subCreateTool);
        expect(virtualSubCreate?.name).toBe('mcp__happy__subsession_create');
        expect(virtualSubCreate?.input?.subsessionId).toBe('sub-42');
        expect(extractSubsessionToolIds(subCreateTool)).toEqual(['sub-42']);

        // Async exec/transfer run inspection (`happy run read / list / cancel`)
        const runReadTool = createTool({
            name: 'Bash',
            input: { command: 'happy run read run-99 --task task-3' },
            result: { stdout: JSON.stringify({ ok: true, data: { runId: 'run-99', terminal: true } }), stderr: '' },
        });
        const virtualRunRead = asVirtualHappyPlatformTool(runReadTool);
        expect(virtualRunRead?.name).toBe('mcp__happy__run_read');
        expect(virtualRunRead?.input).toEqual({ runId: 'run-99', taskId: 'task-3' });
        expect(isLegacyOrchestratorTool(runReadTool)).toBe(false);

        const virtualRunCancel = asVirtualHappyPlatformTool(createTool({
            name: 'Bash',
            input: { command: 'happy run cancel run-99 --reason "done"' },
        }));
        expect(virtualRunCancel?.name).toBe('mcp__happy__run_cancel');
        expect(virtualRunCancel?.input?.runId).toBe('run-99');

        // Help or chained bash commands stay plain Bash
        expect(asVirtualHappyPlatformTool(createTool({
            name: 'Bash',
            input: { command: 'happy context --help' },
        }))).toBeNull();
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
