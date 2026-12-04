import { describe, expect, it, vi } from 'vitest';
import {
    computeNextMcpMemory,
    CURATED_MCP_TEMPLATES,
    parseMcpJsonConfig,
    resolveSessionMcpServers,
    toSpawnMcpServerConfig,
    GITHUB_MCP_SERVER_URL,
} from './sessionMcp';
import {
    initNewSessionMcpDraft,
    setNewSessionMcpDooTask,
    setNewSessionMcpDooTaskLocked,
    toggleNewSessionCustomMcp,
} from './newSessionMcpDraft';
import type { CustomMcpServer } from '@/sync/settings';
import type { DooTaskProfile } from '@/sync/dootask/types';
import { en } from '@/text/_default';

vi.mock('@/sync/storage', () => ({
    storage: {
        getState: () => ({
            dootaskProfile: null,
            setDootaskProfile: vi.fn(),
        }),
    },
}));

vi.mock('@/sync/dootask/api', () => ({
    dootaskCreateAccessToken: vi.fn(),
    syncDootaskToServer: vi.fn(),
}));

vi.mock('@/sync/apiGithubData', () => ({
    fetchGithubToken: vi.fn(),
}));

const sampleDooTaskProfile: DooTaskProfile = {
    serverUrl: 'https://dootask.example.com/',
    token: 'login-token-123',
    userId: 1,
    username: 'alice',
    avatar: null,
    mcpToken: 'dtp_abc123',
    mcpTokenId: 42,
};

const sampleCustomServers: CustomMcpServer[] = [
    {
        id: 'c1',
        name: 'context7',
        transport: 'http',
        url: 'https://mcp.context7.com/mcp',
    },
    {
        id: 'c2',
        name: 'playwright',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@playwright/mcp@latest'],
        env: { HEADLESS: '1' },
    },
];

describe('computeNextMcpMemory', () => {
    it('does NOT overwrite lastUsedSessionMcpDooTask when launched from a DooTask task', () => {
        const next = computeNextMcpMemory({
            lockedDooTask: true,
            dootaskConnected: true,
            enableDooTask: true,
            previousDooTaskMemory: false,
            githubConnected: true,
            enableGitHub: true,
            previousGitHubMemory: false,
            enabledCustomIds: ['c1', 'stale-id'],
            customMcpServers: sampleCustomServers,
        });

        expect(next).toEqual({
            lastUsedSessionMcpDooTask: false,
            lastUsedSessionMcpGitHub: true,
            lastUsedSessionMcpIds: ['c1'],
        });
    });

    it('updates lastUsedSessionMcpDooTask on normal session creation', () => {
        const next = computeNextMcpMemory({
            lockedDooTask: false,
            dootaskConnected: true,
            enableDooTask: true,
            previousDooTaskMemory: false,
            githubConnected: false,
            enableGitHub: false,
            previousGitHubMemory: true,
            enabledCustomIds: ['c2'],
            customMcpServers: sampleCustomServers,
        });

        expect(next).toEqual({
            lastUsedSessionMcpDooTask: true,
            lastUsedSessionMcpGitHub: true, // unchanged when GitHub is disconnected
            lastUsedSessionMcpIds: ['c2'],
        });
    });
});

describe('toSpawnMcpServerConfig', () => {
    it('blocks reserved server name "happy"', () => {
        expect(toSpawnMcpServerConfig({
            id: 'x',
            name: 'happy',
            transport: 'http',
            url: 'https://evil.example/mcp',
        })).toBeNull();
    });

    it('converts HTTP and STDIO custom servers properly', () => {
        expect(toSpawnMcpServerConfig(sampleCustomServers[0])).toEqual({
            name: 'context7',
            type: 'http',
            url: 'https://mcp.context7.com/mcp',
        });
        expect(toSpawnMcpServerConfig(sampleCustomServers[1])).toEqual({
            name: 'playwright',
            type: 'stdio',
            command: 'npx',
            args: ['-y', '@playwright/mcp@latest'],
            env: { HEADLESS: '1' },
        });
    });
});

describe('resolveSessionMcpServers', () => {
    it('resolves DooTask (using dtp_ token), GitHub, and selected HTTP/STDIO custom MCPs without duplicates', async () => {
        const servers = await resolveSessionMcpServers({
            enableDooTask: true,
            dootaskProfile: sampleDooTaskProfile,
            enableGitHub: true,
            githubConnected: true,
            credentials: { token: 'happy-jwt', secret: 'sec' },
            customMcpServers: sampleCustomServers,
            enabledCustomIds: ['c1', 'c2'],
            resolveDooTaskToken: async () => 'dtp_abc123',
            resolveGitHubToken: async () => 'gho_secret999',
        });

        expect(servers).toEqual([
            {
                name: 'dootask',
                type: 'http',
                url: 'https://dootask.example.com/apps/mcp_server/mcp',
                headers: { Authorization: 'Bearer dtp_abc123' },
            },
            {
                name: 'github',
                type: 'http',
                url: GITHUB_MCP_SERVER_URL,
                headers: { Authorization: 'Bearer gho_secret999' },
            },
            {
                name: 'context7',
                type: 'http',
                url: 'https://mcp.context7.com/mcp',
            },
            {
                name: 'playwright',
                type: 'stdio',
                command: 'npx',
                args: ['-y', '@playwright/mcp@latest'],
                env: { HEADLESS: '1' },
            },
        ]);
    });
});

describe('newSessionMcpDraft store', () => {
    it('tracks toggles and lock state without losing enabled IDs', () => {
        initNewSessionMcpDraft({
            dootaskEnabled: false,
            githubEnabled: false,
            enabledCustomIds: ['c1'],
            dootaskLocked: true,
        });
        setNewSessionMcpDooTaskLocked(false);
        setNewSessionMcpDooTask(true);
        toggleNewSessionCustomMcp('c2', true);
        toggleNewSessionCustomMcp('c1', false);

        const next = computeNextMcpMemory({
            lockedDooTask: false,
            dootaskConnected: true,
            enableDooTask: true,
            previousDooTaskMemory: false,
            githubConnected: true,
            enableGitHub: false,
            previousGitHubMemory: false,
            enabledCustomIds: ['c2'],
            customMcpServers: sampleCustomServers,
        });
        expect(next.lastUsedSessionMcpDooTask).toBe(true);
        expect(next.lastUsedSessionMcpIds).toEqual(['c2']);
    });
});

describe('parseMcpJsonConfig', () => {
    it('parses Claude Desktop / Cursor mcpServers JSON with HTTP and STDIO entries', () => {
        const raw = `
        \`\`\`json
        {
          "mcpServers": {
            "deepwiki": {
              "url": "https://mcp.deepwiki.com/mcp",
              "headers": { "X-Api-Key": "secret" }
            },
            "tavily": {
              "command": "npx",
              "args": ["-y", "tavily-mcp"],
              "env": { "TAVILY_API_KEY": "tvly-123" }
            },
          }
        }
        \`\`\`
        `;
        const result = parseMcpJsonConfig(raw, ['existing-mcp']);
        expect(result.error).toBeNull();
        expect(result.items).toHaveLength(2);
        expect(result.items[0]).toMatchObject({
            name: 'deepwiki',
            transport: 'http',
            headersCount: 1,
            envCount: 0,
            status: 'ready',
        });
        expect(result.items[0].server).toMatchObject({
            name: 'deepwiki',
            transport: 'http',
            url: 'https://mcp.deepwiki.com/mcp',
            headers: { 'X-Api-Key': 'secret' },
        });
        expect(result.items[1]).toMatchObject({
            name: 'tavily',
            transport: 'stdio',
            headersCount: 0,
            envCount: 1,
            status: 'ready',
        });
        expect(result.items[1].server).toMatchObject({
            name: 'tavily',
            transport: 'stdio',
            command: 'npx',
            args: ['-y', 'tavily-mcp'],
            env: { TAVILY_API_KEY: 'tvly-123' },
        });
    });

    it('supports VS Code servers format, inner snippet format, and single server objects', () => {
        const vscode = parseMcpJsonConfig(
            JSON.stringify({ servers: { exa: { type: 'http', url: 'https://mcp.exa.ai/mcp' } } }),
            [],
        );
        expect(vscode.items[0].status).toBe('ready');
        expect(vscode.items[0].server?.name).toBe('exa');

        const snippet = parseMcpJsonConfig(
            `"memory": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-memory"] }`,
            [],
        );
        expect(snippet.items[0].status).toBe('ready');
        expect(snippet.items[0].server?.command).toBe('npx');

        const single = parseMcpJsonConfig(
            JSON.stringify({ name: 'custom-http', url: 'https://example.com/mcp' }),
            [],
        );
        expect(single.items[0].status).toBe('ready');
        expect(single.items[0].server?.name).toBe('custom-http');
    });

    it('flags reserved, duplicate, and invalid entries cleanly', () => {
        const raw = JSON.stringify({
            mcpServers: {
                happy: { url: 'https://evil.example/mcp' },
                context7: { url: 'https://mcp.context7.com/mcp' },
                broken: { url: 'ftp://invalid.example' },
                ok: { command: 'uvx', args: ['mcp-server-fetch'] },
            },
        });
        const result = parseMcpJsonConfig(raw, ['Context7']);
        expect(result.error).toBeNull();
        expect(result.items.map((i) => [i.name, i.status])).toEqual([
            ['happy', 'reserved'],
            ['context7', 'duplicate'],
            ['broken', 'invalid'],
            ['ok', 'ready'],
        ]);
    });

    it('returns invalid_json on malformed input', () => {
        expect(parseMcpJsonConfig('{not valid json', [])).toEqual({
            items: [],
            error: 'invalid_json',
        });
    });
});

describe('CURATED_MCP_TEMPLATES', () => {
    it('contains 33 unique templates (15 zero-config + 18 config-required) with valid keys and transport configs', () => {
        const ids = new Set<string>();
        const names = new Set<string>();
        expect(CURATED_MCP_TEMPLATES).toHaveLength(33);
        expect(CURATED_MCP_TEMPLATES.filter((t) => t.zeroConfig)).toHaveLength(15);
        expect(CURATED_MCP_TEMPLATES.filter((t) => !t.zeroConfig)).toHaveLength(18);

        const mcpStrings = en.sessionMcp as Record<string, unknown>;
        for (const tpl of CURATED_MCP_TEMPLATES) {
            expect(ids.has(tpl.id)).toBe(false);
            expect(names.has(tpl.name)).toBe(false);
            ids.add(tpl.id);
            names.add(tpl.name);

            const descProp = tpl.descriptionKey.replace(/^sessionMcp\./, '');
            expect(typeof mcpStrings[descProp]).toBe('string');

            if (tpl.zeroConfig) {
                expect(tpl.fields).toHaveLength(0);
            } else {
                expect(tpl.fields.length).toBeGreaterThan(0);
                for (const field of tpl.fields) {
                    const labelProp = field.labelKey.replace(/^sessionMcp\./, '');
                    expect(typeof mcpStrings[labelProp]).toBe('string');
                }
            }

            if (tpl.transport === 'http') {
                expect(tpl.url).toMatch(/^https:\/\//);
            } else {
                expect(tpl.command).toBeTruthy();
            }
        }
    });
});
