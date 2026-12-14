import { request } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { ApiSessionClient } from '@/api/apiSession';
import { invokeSessionBridgeAction } from '@/cli/bridgeClient';
import {
    HAPPY_SESSION_BRIDGE_TOKEN_ENV,
    HAPPY_SESSION_BRIDGE_URL_ENV,
    HAPPY_SESSION_ID_ENV,
} from '@/cli/sessionBridge';
import { startHappyServer } from './startHappyServer';

// The orchestrator CLI bridge actions settle a run's callback when their result shows the run ended in full,
// while the MCP surface itself stays slim (UI-only tools: change_title, preview_html, send_file).
describe('startHappyServer minimal UI MCP + CLI bridge actions', () => {
    const endedAt = '2026-11-03T00:00:05.000Z';
    const task = (taskId: string) => ({ taskId, status: 'completed', outputText: `${taskId} done` });
    const ended = (tasks: unknown[], total: number) => ({
        runId: 'run-1',
        terminal: true,
        run: { status: 'completed', updatedAt: endedAt, summary: { total, queued: 0, running: 0, completed: total, failed: 0, cancelled: 0 } },
        tasks,
    });

    let api: Record<string, ReturnType<typeof vi.fn>>;
    let server: Awaited<ReturnType<typeof startHappyServer>>;
    let mcp: Client;

    beforeEach(async () => {
        api = {
            orchestratorCallbacksAck: vi.fn(async () => {}),
            orchestratorPend: vi.fn(),
            orchestratorExec: vi.fn(),
            scheduledTaskList: vi.fn(async () => [{ id: 'sched-1', title: 'Daily check' }]),
            sendClaudeSessionMessage: vi.fn(),
            renameSessionTitle: vi.fn(async (title: string, opts?: { pinned?: boolean }) => ({
                title,
                pinned: opts?.pinned ?? true,
            })),
        };
        let pinned = false;
        server = await startHappyServer(
            {
                sessionId: 'session-1',
                getMetadataSnapshot: () => null,
                get isTitlePinned() { return pinned; },
                setTitlePinnedForTest: (v: boolean) => { pinned = v; },
                ...api,
            } as unknown as ApiSessionClient,
            { publishCliBridge: false },
        );
        mcp = new Client({ name: 'test', version: '1.0.0' });
        await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url)));
    });

    afterEach(async () => {
        await mcp.close();
        await server.stop();
    });

    const invoke = <T = any>(action: string, args: Record<string, unknown>) =>
        invokeSessionBridgeAction<T>(action, args, {
            env: {
                [HAPPY_SESSION_ID_ENV]: 'session-1',
                [HAPPY_SESSION_BRIDGE_URL_ENV]: server.bridgeUrl,
                [HAPPY_SESSION_BRIDGE_TOKEN_ENV]: server.bridgeToken,
            },
        });

    it('exposes only UI-focused tools over MCP and moves orch/schedule to the session bridge', async () => {
        const listed = await mcp.listTools();
        expect(listed.tools.map((t) => t.name).sort()).toEqual([
            'change_title',
            'preview_html',
            'send_file',
        ]);
        expect(server.toolNames).toEqual(['change_title', 'preview_html', 'send_file']);

        const sched = await invoke<{ tasks: unknown[] }>('schedule.list', {});
        expect(sched.tasks).toEqual([{ id: 'sched-1', title: 'Daily check' }]);
    });

    it('run.read fetches the run as it is now, and settles its callback when every task is shown', async () => {
        api.orchestratorPend.mockResolvedValue({ ok: true, data: { ...ended([task('a'), task('b')], 2), changed: true, cursor: 'c1' } });

        const data = await invoke('run.read', { runId: 'run-1' });
        expect(api.orchestratorPend).toHaveBeenCalledWith('run-1');
        expect(data).not.toHaveProperty('cursor');
        expect(data).not.toHaveProperty('next');
        expect(data.tasks).toHaveLength(2);
        expect(api.orchestratorCallbacksAck).toHaveBeenCalledWith([{ runId: 'run-1', knownAt: endedAt }]);
    });

    it('run.read of one task leaves the callback owed, as does a run still going, which it says to await', async () => {
        api.orchestratorPend.mockResolvedValueOnce({ ok: true, data: ended([task('a'), task('b')], 2) });
        expect((await invoke('run.read', { runId: 'run-1', taskId: 'b' })).tasks).toEqual([expect.objectContaining({ taskId: 'b' })]);

        api.orchestratorPend.mockResolvedValueOnce({ ok: true, data: { ...ended([task('a')], 1), terminal: false, run: { status: 'running', updatedAt: endedAt, summary: { total: 1 } } } });
        expect((await invoke('run.read', { runId: 'run-1' })).next.hint).toContain('<orchestrator-callback>');
        expect(api.orchestratorCallbacksAck).not.toHaveBeenCalled();
    });

    it('rejects MCP requests carrying a foreign Origin', async () => {
        const res = await fetch(server.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
            body: '{}',
        });
        expect(res.status).toBe(403);
    });

    it('rejects MCP requests whose Host is not loopback', async () => {
        const status = await new Promise<number>((resolve, reject) => {
            const req = request(server.url, {
                method: 'POST',
                headers: { host: 'evil.example', 'content-type': 'application/json' },
            }, (res) => {
                res.resume();
                resolve(res.statusCode ?? 0);
            });
            req.on('error', reject);
            req.end('{}');
        });
        expect(status).toBe(403);
    });

    it('lets a same-origin loopback request through the guard', async () => {
        const { origin } = new URL(server.url);
        const res = await fetch(server.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin },
            body: '{}',
        });
        expect(res.status).not.toBe(403);
    });

    it('exec settles the callback of a run it returns finished', async () => {
        api.orchestratorExec.mockResolvedValue({ ok: true, data: ended([task('a')], 1) });
        await invoke('exec', { command: 'true', machineIds: ['machine-1'] });
        expect(api.orchestratorCallbacksAck).toHaveBeenCalledWith([{ runId: 'run-1', knownAt: endedAt }]);
    });

    it('session.rename updates the session title via bridge action and pins by default', async () => {
        const res = await invoke<{ sessionId: string; title: string; pinned: boolean }>('session.rename', {
            title: 'Migrate auth flow',
        });
        expect(api.renameSessionTitle).toHaveBeenCalledWith('Migrate auth flow', { pinned: true });
        expect(res).toEqual({ sessionId: 'session-1', title: 'Migrate auth flow', pinned: true });
    });

    it('change_title returns non-error no-op when title is pinned', async () => {
        const pinnedApi = {
            ...api,
            isTitlePinned: true,
        };
        const pinnedServer = await startHappyServer(
            { sessionId: 'session-pinned', getMetadataSnapshot: () => null, ...pinnedApi } as unknown as ApiSessionClient,
            { publishCliBridge: false },
        );
        const pinnedMcp = new Client({ name: 'test-pinned', version: '1.0.0' });
        await pinnedMcp.connect(new StreamableHTTPClientTransport(new URL(pinnedServer.url)));
        try {
            const result = await pinnedMcp.callTool({ name: 'change_title', arguments: { title: 'Ignored' } });
            expect(result.isError).toBe(false);
            expect(api.sendClaudeSessionMessage).not.toHaveBeenCalled();
        } finally {
            await pinnedMcp.close();
            await pinnedServer.stop();
        }
    });
});
