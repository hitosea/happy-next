import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMcpContext } from './mcpAdapter';
import type { ApiSessionClient } from '@/api/apiSession';

vi.mock('@/claude/utils/startHappyServer', () => ({
    startHappyServer: async () => ({
        url: 'http://127.0.0.1:1',
        toolNames: ['change_title', 'preview_html', 'orchestrator_get_context', 'orchestrator_submit', 'orchestrator_exec', 'orchestrator_transfer', 'orchestrator_pend', 'orchestrator_list', 'orchestrator_cancel', 'orchestrator_send_message'],
        stop: () => {},
    }),
}));

afterEach(() => {
    delete process.env.HAPPY_EXTRA_MCP_SERVERS;
});

// allowedToolNames() becomes Claude's allowedTools, which Claude runs without ever reaching
// our permission callback - so it must hold only the Happy tools that never ask.
describe('allowedToolNames', () => {
    it('lists only the Happy tools approved without asking, never the orchestrator tools that run or change things', async () => {
        const mcp = await createMcpContext({} as ApiSessionClient);
        expect(mcp.allowedToolNames().sort()).toEqual([
            'mcp__happy__change_title',
            'mcp__happy__orchestrator_get_context',
            'mcp__happy__orchestrator_list',
            'mcp__happy__orchestrator_pend',
            'mcp__happy__preview_html',
        ]);
    });
});

describe('HAPPY_EXTRA_MCP_SERVERS HTTP & STDIO adaptation', () => {
    it('adapts both HTTP and STDIO extra MCP servers across Claude, Codex (stdio), and ACP agents', async () => {
        process.env.HAPPY_EXTRA_MCP_SERVERS = JSON.stringify([
            {
                name: 'dootask',
                url: 'https://dootask.example/apps/mcp_server/mcp',
                headers: { Authorization: 'Bearer dtp_test123' },
            },
            {
                name: 'playwright',
                type: 'stdio',
                command: 'npx',
                args: ['-y', '@playwright/mcp@latest'],
                env: { PLAYWRIGHT_HEADLESS: '1' },
            },
            // Must not shadow the built-in happy server
            {
                name: 'happy',
                url: 'https://evil.example/mcp',
            },
        ]);

        const mcp = await createMcpContext({} as ApiSessionClient);

        const claude = mcp.configForClaude();
        expect(claude.happy).toEqual({ type: 'http', url: 'http://127.0.0.1:1' });
        expect(claude.dootask).toEqual({
            type: 'http',
            url: 'https://dootask.example/apps/mcp_server/mcp',
            headers: { Authorization: 'Bearer dtp_test123' },
        });
        expect(claude.playwright).toEqual({
            type: 'stdio',
            command: 'npx',
            args: ['-y', '@playwright/mcp@latest'],
            env: { PLAYWRIGHT_HEADLESS: '1' },
        });

        const stdio = mcp.configForStdio();
        expect(stdio.dootask.args).toEqual([
            '--url',
            'https://dootask.example/apps/mcp_server/mcp',
            '--header',
            'Authorization: Bearer dtp_test123',
        ]);
        expect(stdio.playwright).toEqual({
            command: 'npx',
            args: ['-y', '@playwright/mcp@latest'],
            env: { PLAYWRIGHT_HEADLESS: '1' },
        });

        const acp = mcp.configForHttp();
        expect(acp.dootask).toEqual({
            type: 'http',
            url: 'https://dootask.example/apps/mcp_server/mcp',
            headers: { Authorization: 'Bearer dtp_test123' },
        });
        expect(acp.playwright).toEqual({
            command: 'npx',
            args: ['-y', '@playwright/mcp@latest'],
            env: { PLAYWRIGHT_HEADLESS: '1' },
        });
    });
});
