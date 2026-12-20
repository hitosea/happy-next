import type { AuthCredentials } from '@/auth/tokenStorage';
import type { DooTaskProfile } from '@/sync/dootask/types';
import { dootaskCreateAccessToken, syncDootaskToServer } from '@/sync/dootask/api';
import { fetchGithubToken } from '@/sync/apiGithubData';
import type { SpawnMcpServerConfig } from '@/sync/ops';
import type { CustomMcpServer } from '@/sync/settings';
import { storage } from '@/sync/storage';

export const GITHUB_MCP_SERVER_URL = 'https://api.githubcopilot.com/mcp/';

export interface CuratedMcpTemplateField {
    key: string;
    target: 'header' | 'env' | 'arg';
    labelKey: string;
    placeholder: string;
    secret?: boolean;
    optional?: boolean;
    defaultValue?: string;
    /** Optional prefix automatically prepended if user pastes a raw token or arg value (e.g. "Bearer ", "--project-id=") */
    prefix?: string;
}

export interface CuratedMcpTemplate {
    id: string;
    name: string;
    label: string;
    descriptionKey: string;
    transport: 'http' | 'stdio';
    url?: string;
    command?: string;
    args?: string[];
    zeroConfig: boolean;
    fields: CuratedMcpTemplateField[];
}

export const CURATED_MCP_TEMPLATES: readonly CuratedMcpTemplate[] = [
    // Zero-config templates (16)
    {
        id: 'curated-context7',
        name: 'context7',
        label: 'Context7',
        descriptionKey: 'sessionMcp.curatedContext7',
        transport: 'http',
        url: 'https://mcp.context7.com/mcp',
        zeroConfig: true,
        fields: [],
    },
    {
        id: 'curated-deepwiki',
        name: 'deepwiki',
        label: 'DeepWiki',
        descriptionKey: 'sessionMcp.curatedDeepWiki',
        transport: 'http',
        url: 'https://mcp.deepwiki.com/mcp',
        zeroConfig: true,
        fields: [],
    },
    {
        id: 'curated-exa',
        name: 'exa',
        label: 'Exa Search',
        descriptionKey: 'sessionMcp.curatedExa',
        transport: 'http',
        url: 'https://mcp.exa.ai/mcp',
        zeroConfig: true,
        fields: [],
    },
    {
        id: 'curated-playwright',
        name: 'playwright',
        label: 'Playwright',
        descriptionKey: 'sessionMcp.curatedPlaywright',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@playwright/mcp@latest'],
        zeroConfig: true,
        fields: [],
    },
    {
        id: 'curated-chrome-devtools',
        name: 'chrome-devtools',
        label: 'Chrome DevTools',
        descriptionKey: 'sessionMcp.curatedChromeDevTools',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', 'chrome-devtools-mcp@latest'],
        zeroConfig: true,
        fields: [],
    },
    {
        id: 'curated-mobile-mcp',
        name: 'mobile-mcp',
        label: 'Mobile MCP',
        descriptionKey: 'sessionMcp.curatedMobileMcp',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@mobilenext/mobile-mcp@latest'],
        zeroConfig: true,
        fields: [],
    },
    {
        id: 'curated-shadcn',
        name: 'shadcn',
        label: 'shadcn/ui',
        descriptionKey: 'sessionMcp.curatedShadcn',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', 'shadcn@latest', 'mcp'],
        zeroConfig: true,
        fields: [],
    },
    {
        id: 'curated-repomix',
        name: 'repomix',
        label: 'Repomix',
        descriptionKey: 'sessionMcp.curatedRepomix',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', 'repomix', '--mcp'],
        zeroConfig: true,
        fields: [],
    },
    {
        id: 'curated-kubernetes',
        name: 'kubernetes',
        label: 'Kubernetes',
        descriptionKey: 'sessionMcp.curatedKubernetes',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', 'kubernetes-mcp-server@latest'],
        zeroConfig: true,
        fields: [],
    },
    {
        id: 'curated-fetch',
        name: 'fetch',
        label: 'Fetch',
        descriptionKey: 'sessionMcp.curatedFetch',
        transport: 'stdio',
        command: 'uvx',
        args: ['mcp-server-fetch'],
        zeroConfig: true,
        fields: [],
    },
    {
        id: 'curated-markitdown',
        name: 'markitdown',
        label: 'MarkItDown',
        descriptionKey: 'sessionMcp.curatedMarkItDown',
        transport: 'stdio',
        command: 'uvx',
        args: ['markitdown-mcp'],
        zeroConfig: true,
        fields: [],
    },
    {
        id: 'curated-edgeone-pages',
        name: 'edgeone-pages',
        label: 'EdgeOne Pages',
        descriptionKey: 'sessionMcp.curatedEdgeOnePages',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', 'edgeone-pages-mcp'],
        zeroConfig: true,
        fields: [],
    },
    {
        id: 'curated-sequential-thinking',
        name: 'sequential-thinking',
        label: 'Sequential Thinking',
        descriptionKey: 'sessionMcp.curatedSequentialThinking',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-sequential-thinking'],
        zeroConfig: true,
        fields: [],
    },
    {
        id: 'curated-memory',
        name: 'memory',
        label: 'Memory',
        descriptionKey: 'sessionMcp.curatedMemory',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-memory'],
        zeroConfig: true,
        fields: [],
    },
    {
        id: 'curated-12306',
        name: '12306',
        label: '12306',
        descriptionKey: 'sessionMcp.curated12306',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '12306-mcp'],
        zeroConfig: true,
        fields: [],
    },
    {
        id: 'curated-health-vietnam',
        name: 'health-vietnam',
        label: 'Health Vietnam',
        descriptionKey: 'sessionMcp.curatedHealthVietnam',
        transport: 'http',
        url: 'https://healthvietnam.com/mcp',
        zeroConfig: true,
        fields: [],
    },

    // Token / config-required templates (18)
    {
        id: 'curated-notion',
        name: 'notion',
        label: 'Notion',
        descriptionKey: 'sessionMcp.curatedNotion',
        transport: 'http',
        url: 'https://mcp.notion.com/mcp',
        zeroConfig: false,
        fields: [
            {
                key: 'Authorization',
                target: 'header',
                labelKey: 'sessionMcp.fieldNotionToken',
                placeholder: 'ntn_xxxxxxxxxxxx',
                secret: true,
                prefix: 'Bearer ',
            },
        ],
    },
    {
        id: 'curated-linear',
        name: 'linear',
        label: 'Linear',
        descriptionKey: 'sessionMcp.curatedLinear',
        transport: 'http',
        url: 'https://mcp.linear.app/mcp',
        zeroConfig: false,
        fields: [
            {
                key: 'Authorization',
                target: 'header',
                labelKey: 'sessionMcp.fieldLinearToken',
                placeholder: 'lin_api_xxxxxxxxxxxx',
                secret: true,
                prefix: 'Bearer ',
            },
        ],
    },
    {
        id: 'curated-tavily',
        name: 'tavily',
        label: 'Tavily',
        descriptionKey: 'sessionMcp.curatedTavily',
        transport: 'http',
        url: 'https://mcp.tavily.com/mcp/',
        zeroConfig: false,
        fields: [
            {
                key: 'Authorization',
                target: 'header',
                labelKey: 'sessionMcp.fieldTavilyApiKey',
                placeholder: 'tvly-xxxxxxxxxxxx',
                secret: true,
                prefix: 'Bearer ',
            },
        ],
    },
    {
        id: 'curated-firecrawl',
        name: 'firecrawl',
        label: 'Firecrawl',
        descriptionKey: 'sessionMcp.curatedFirecrawl',
        transport: 'http',
        url: 'https://mcp.firecrawl.dev/v2/mcp',
        zeroConfig: false,
        fields: [
            {
                key: 'Authorization',
                target: 'header',
                labelKey: 'sessionMcp.fieldFirecrawlApiKey',
                placeholder: 'fc-xxxxxxxxxxxx',
                secret: true,
                prefix: 'Bearer ',
            },
        ],
    },
    {
        id: 'curated-brave-search',
        name: 'brave-search',
        label: 'Brave Search',
        descriptionKey: 'sessionMcp.curatedBraveSearch',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@brave/brave-search-mcp-server'],
        zeroConfig: false,
        fields: [
            {
                key: 'BRAVE_API_KEY',
                target: 'env',
                labelKey: 'sessionMcp.fieldBraveApiKey',
                placeholder: 'BSAxxxxxxxxxxxx',
                secret: true,
            },
        ],
    },
    {
        id: 'curated-figma',
        name: 'figma',
        label: 'Figma',
        descriptionKey: 'sessionMcp.curatedFigma',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', 'figma-developer-mcp', '--stdio'],
        zeroConfig: false,
        fields: [
            {
                key: 'FIGMA_API_KEY',
                target: 'env',
                labelKey: 'sessionMcp.fieldFigmaApiKey',
                placeholder: 'figd_xxxxxxxxxxxx',
                secret: true,
            },
        ],
    },
    {
        id: 'curated-cloudflare',
        name: 'cloudflare',
        label: 'Cloudflare',
        descriptionKey: 'sessionMcp.curatedCloudflare',
        transport: 'http',
        url: 'https://mcp.cloudflare.com/mcp',
        zeroConfig: false,
        fields: [
            {
                key: 'Authorization',
                target: 'header',
                labelKey: 'sessionMcp.fieldCloudflareToken',
                placeholder: 'Cloudflare API Token',
                secret: true,
                prefix: 'Bearer ',
            },
        ],
    },
    {
        id: 'curated-stripe',
        name: 'stripe',
        label: 'Stripe',
        descriptionKey: 'sessionMcp.curatedStripe',
        transport: 'http',
        url: 'https://mcp.stripe.com',
        zeroConfig: false,
        fields: [
            {
                key: 'Authorization',
                target: 'header',
                labelKey: 'sessionMcp.fieldStripeApiKey',
                placeholder: 'rk_live_... / sk_test_...',
                secret: true,
                prefix: 'Bearer ',
            },
        ],
    },
    {
        id: 'curated-dbhub',
        name: 'dbhub',
        label: 'DBHub',
        descriptionKey: 'sessionMcp.curatedDbHub',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@bytebase/dbhub', '--transport', 'stdio'],
        zeroConfig: false,
        fields: [
            {
                key: 'DSN',
                target: 'env',
                labelKey: 'sessionMcp.fieldDbHubDsn',
                placeholder: 'postgres://user:pass@host:5432/dbname',
                secret: true,
            },
        ],
    },
    {
        id: 'curated-supabase',
        name: 'supabase',
        label: 'Supabase',
        descriptionKey: 'sessionMcp.curatedSupabase',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@supabase/mcp-server-supabase'],
        zeroConfig: false,
        fields: [
            {
                key: 'SUPABASE_ACCESS_TOKEN',
                target: 'env',
                labelKey: 'sessionMcp.fieldSupabaseToken',
                placeholder: 'sbp_xxxxxxxxxxxx',
                secret: true,
            },
        ],
    },
    {
        id: 'curated-mongodb',
        name: 'mongodb',
        label: 'MongoDB',
        descriptionKey: 'sessionMcp.curatedMongoDb',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', 'mongodb-mcp-server'],
        zeroConfig: false,
        fields: [
            {
                key: 'MDB_MCP_CONNECTION_STRING',
                target: 'env',
                labelKey: 'sessionMcp.fieldMongoDbUri',
                placeholder: 'mongodb+srv://user:pass@cluster/db',
                secret: true,
            },
        ],
    },
    {
        id: 'curated-redis',
        name: 'redis',
        label: 'Redis',
        descriptionKey: 'sessionMcp.curatedRedis',
        transport: 'stdio',
        command: 'uvx',
        args: ['redis-mcp-server'],
        zeroConfig: false,
        fields: [
            {
                key: 'REDIS_URL',
                target: 'env',
                labelKey: 'sessionMcp.fieldRedisUrl',
                placeholder: 'redis://localhost:6379/0',
                secret: true,
            },
        ],
    },
    {
        id: 'curated-sentry',
        name: 'sentry',
        label: 'Sentry',
        descriptionKey: 'sessionMcp.curatedSentry',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@sentry/mcp-server'],
        zeroConfig: false,
        fields: [
            {
                key: 'SENTRY_ACCESS_TOKEN',
                target: 'env',
                labelKey: 'sessionMcp.fieldSentryToken',
                placeholder: 'sntrys_xxxxxxxxxxxx',
                secret: true,
            },
        ],
    },
    {
        id: 'curated-grafana',
        name: 'grafana',
        label: 'Grafana',
        descriptionKey: 'sessionMcp.curatedGrafana',
        transport: 'stdio',
        command: 'uvx',
        args: ['mcp-grafana'],
        zeroConfig: false,
        fields: [
            {
                key: 'GRAFANA_URL',
                target: 'env',
                labelKey: 'sessionMcp.fieldGrafanaUrl',
                placeholder: 'https://grafana.example.com',
            },
            {
                key: 'GRAFANA_SERVICE_ACCOUNT_TOKEN',
                target: 'env',
                labelKey: 'sessionMcp.fieldGrafanaToken',
                placeholder: 'glsa_xxxxxxxxxxxx',
                secret: true,
            },
        ],
    },
    {
        id: 'curated-gitlab',
        name: 'gitlab',
        label: 'GitLab',
        descriptionKey: 'sessionMcp.curatedGitLab',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@zereight/mcp-gitlab'],
        zeroConfig: false,
        fields: [
            {
                key: 'GITLAB_PERSONAL_ACCESS_TOKEN',
                target: 'env',
                labelKey: 'sessionMcp.fieldGitLabToken',
                placeholder: 'glpat-xxxxxxxxxxxx',
                secret: true,
            },
            {
                key: 'GITLAB_API_URL',
                target: 'env',
                labelKey: 'sessionMcp.fieldGitLabApiUrl',
                placeholder: 'https://gitlab.com/api/v4',
                optional: true,
                defaultValue: 'https://gitlab.com/api/v4',
            },
        ],
    },
    {
        id: 'curated-apifox',
        name: 'apifox',
        label: 'Apifox',
        descriptionKey: 'sessionMcp.curatedApifox',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', 'apifox-mcp-server@latest'],
        zeroConfig: false,
        fields: [
            {
                key: 'projectId',
                target: 'arg',
                labelKey: 'sessionMcp.fieldApifoxProjectId',
                placeholder: '1234567',
                prefix: '--project-id=',
            },
            {
                key: 'APIFOX_ACCESS_TOKEN',
                target: 'env',
                labelKey: 'sessionMcp.fieldApifoxToken',
                placeholder: 'APS-xxxxxxxxxxxx',
                secret: true,
            },
        ],
    },
    {
        id: 'curated-amap',
        name: 'amap-maps',
        label: '高德地图',
        descriptionKey: 'sessionMcp.curatedAmap',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@amap/amap-maps-mcp-server'],
        zeroConfig: false,
        fields: [
            {
                key: 'AMAP_MAPS_API_KEY',
                target: 'env',
                labelKey: 'sessionMcp.fieldAmapApiKey',
                placeholder: 'AMap WebService API Key',
                secret: true,
            },
        ],
    },
    {
        id: 'curated-feishu',
        name: 'feishu',
        label: '飞书 / Lark',
        descriptionKey: 'sessionMcp.curatedFeishu',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@larksuiteoapi/lark-mcp', 'mcp', '-m', 'stdio'],
        zeroConfig: false,
        fields: [
            {
                key: 'APP_ID',
                target: 'env',
                labelKey: 'sessionMcp.fieldFeishuAppId',
                placeholder: 'cli_xxxxxxxxxxxx',
            },
            {
                key: 'APP_SECRET',
                target: 'env',
                labelKey: 'sessionMcp.fieldFeishuAppSecret',
                placeholder: 'App Secret',
                secret: true,
            },
        ],
    },
];

export type ParsedMcpImportStatus = 'ready' | 'duplicate' | 'reserved' | 'invalid';

export interface ParsedMcpImportItem {
    name: string;
    transport?: 'http' | 'stdio';
    summary: string;
    headersCount: number;
    envCount: number;
    status: ParsedMcpImportStatus;
    server?: CustomMcpServer;
}

export interface ParseMcpJsonResult {
    items: ParsedMcpImportItem[];
    error: 'empty' | 'invalid_json' | 'no_servers' | null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidHttpUrlString(value: string): boolean {
    try {
        const parsed = new URL(value.trim());
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
        return false;
    }
}

function toStringRecord(value: unknown): Record<string, string> | undefined {
    if (!isPlainRecord(value)) return undefined;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(value)) {
        const key = k.trim();
        if (!key || v === undefined || v === null) continue;
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
            out[key] = String(v);
        }
    }
    return Object.keys(out).length > 0 ? out : undefined;
}

function tryParseJsonLoose(raw: string): unknown {
    let text = raw.trim();
    // Strip optional Markdown fenced code block (```json ... ```)
    const fenceMatch = text.match(/^```(?:jsonc?|json5|javascript|js)?\s*\n?([\s\S]*?)\n?```$/i);
    if (fenceMatch) {
        text = fenceMatch[1].trim();
    }

    const attempts = [
        text,
        // Trailing comma cleanup
        text.replace(/,\s*([}\]])/g, '$1'),
        // Snippet copied from inside "mcpServers": { "foo": { ... } }
        `{${text.replace(/,\s*$/, '')}}`,
        `{${text.replace(/,\s*$/, '')}}`.replace(/,\s*([}\]])/g, '$1'),
    ];

    for (const candidate of attempts) {
        try {
            return JSON.parse(candidate);
        } catch {
            // Try next fallback
        }
    }
    throw new SyntaxError('Invalid JSON');
}

function isSingleServerEntry(obj: Record<string, unknown>): boolean {
    return (
        typeof obj.command === 'string'
        || typeof obj.url === 'string'
        || typeof obj.serverUrl === 'string'
        || typeof obj.httpUrl === 'string'
    );
}

function extractServerEntries(parsed: unknown): Array<[string, unknown]> {
    if (!isPlainRecord(parsed)) return [];

    // Format 1: { mcpServers: { ... } } (Claude Desktop / Cursor / Windsurf / Cline)
    if (isPlainRecord(parsed.mcpServers)) {
        return Object.entries(parsed.mcpServers);
    }

    // Format 2: { servers: { ... } } (VS Code .vscode/mcp.json)
    if (isPlainRecord(parsed.servers)) {
        return Object.entries(parsed.servers);
    }

    // Format 3: { mcp: { servers: { ... } } }
    if (isPlainRecord(parsed.mcp) && isPlainRecord(parsed.mcp.servers)) {
        return Object.entries(parsed.mcp.servers);
    }

    // Format 4: Single server object with name, e.g. { name: "foo", url: "..." }
    if (isSingleServerEntry(parsed)) {
        const name = typeof parsed.name === 'string' ? parsed.name.trim() : '';
        return [[name, parsed]];
    }

    // Format 5: Direct map { "foo": { command/url: ... }, ... }
    return Object.entries(parsed);
}

/**
 * Parses common MCP JSON formats (Claude Desktop `mcpServers`, VS Code `servers`,
 * direct named maps, or single server objects) into validated CustomMcpServer items.
 */
export function parseMcpJsonConfig(
    raw: string,
    existingServerNames: readonly string[],
): ParseMcpJsonResult {
    const trimmed = raw.trim();
    if (!trimmed) {
        return { items: [], error: 'empty' };
    }

    let parsed: unknown;
    try {
        parsed = tryParseJsonLoose(trimmed);
    } catch {
        return { items: [], error: 'invalid_json' };
    }

    const entries = extractServerEntries(parsed);
    if (entries.length === 0) {
        return { items: [], error: 'no_servers' };
    }

    const existingLower = new Set(existingServerNames.map((n) => n.trim().toLowerCase()));
    const seenInBatch = new Set<string>();
    const items: ParsedMcpImportItem[] = [];
    const now = Date.now();

    entries.forEach(([rawName, rawConfig], idx) => {
        const name = rawName.trim();
        const lower = name.toLowerCase();

        if (!name || !isPlainRecord(rawConfig)) {
            items.push({
                name: name || `#${idx + 1}`,
                summary: '',
                headersCount: 0,
                envCount: 0,
                status: 'invalid',
            });
            return;
        }

        const rawUrl = typeof rawConfig.url === 'string'
            ? rawConfig.url.trim()
            : typeof rawConfig.serverUrl === 'string'
                ? rawConfig.serverUrl.trim()
                : typeof rawConfig.httpUrl === 'string'
                    ? rawConfig.httpUrl.trim()
                    : '';
        const rawCommand = typeof rawConfig.command === 'string' ? rawConfig.command.trim() : '';

        const headers = toStringRecord(rawConfig.headers);
        const env = toStringRecord(rawConfig.env);
        const args = Array.isArray(rawConfig.args)
            ? rawConfig.args
                .filter((a) => typeof a === 'string' || typeof a === 'number' || typeof a === 'boolean')
                .map((a) => String(a))
            : undefined;

        let transport: 'http' | 'stdio' | undefined;
        let summary = '';
        if (rawUrl && isValidHttpUrlString(rawUrl)) {
            transport = 'http';
            summary = rawUrl;
        } else if (rawCommand) {
            transport = 'stdio';
            summary = [rawCommand, ...(args ?? [])].filter(Boolean).join(' ');
        }

        if (lower === 'happy') {
            items.push({
                name,
                transport,
                summary,
                headersCount: headers ? Object.keys(headers).length : 0,
                envCount: env ? Object.keys(env).length : 0,
                status: 'reserved',
            });
            return;
        }

        if (!transport) {
            items.push({
                name,
                summary: rawUrl || '',
                headersCount: headers ? Object.keys(headers).length : 0,
                envCount: env ? Object.keys(env).length : 0,
                status: 'invalid',
            });
            return;
        }

        if (existingLower.has(lower) || seenInBatch.has(lower)) {
            items.push({
                name,
                transport,
                summary,
                headersCount: headers ? Object.keys(headers).length : 0,
                envCount: env ? Object.keys(env).length : 0,
                status: 'duplicate',
            });
            return;
        }

        seenInBatch.add(lower);
        const label = typeof rawConfig.label === 'string' && rawConfig.label.trim()
            ? rawConfig.label.trim()
            : name;
        const description = typeof rawConfig.description === 'string' && rawConfig.description.trim()
            ? rawConfig.description.trim()
            : undefined;

        const server: CustomMcpServer = transport === 'http'
            ? {
                id: `custom-${now}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
                name,
                label,
                ...(description ? { description } : {}),
                transport: 'http',
                url: rawUrl,
                ...(headers ? { headers } : {}),
                source: 'custom',
            }
            : {
                id: `custom-${now}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
                name,
                label,
                ...(description ? { description } : {}),
                transport: 'stdio',
                command: rawCommand,
                ...(args && args.length > 0 ? { args } : {}),
                ...(env ? { env } : {}),
                source: 'custom',
            };

        items.push({
            name,
            transport,
            summary,
            headersCount: headers ? Object.keys(headers).length : 0,
            envCount: env ? Object.keys(env).length : 0,
            status: 'ready',
            server,
        });
    });

    return { items, error: null };
}

export function buildDooTaskMcpServerConfig(serverUrl: string, token: string): SpawnMcpServerConfig {
    return {
        name: 'dootask',
        type: 'http',
        url: `${serverUrl.replace(/\/+$/, '')}/apps/mcp_server/mcp`,
        headers: { Authorization: `Bearer ${token}` },
    };
}

export function buildGitHubMcpServerConfig(token: string): SpawnMcpServerConfig {
    return {
        name: 'github',
        type: 'http',
        url: GITHUB_MCP_SERVER_URL,
        headers: { Authorization: `Bearer ${token}` },
    };
}

export function toSpawnMcpServerConfig(server: CustomMcpServer): SpawnMcpServerConfig | null {
    const name = server.name.trim();
    if (!name || name === 'happy') return null;

    if (server.transport === 'stdio') {
        const command = server.command?.trim();
        if (!command) return null;
        return {
            name,
            type: 'stdio',
            command,
            ...(server.args && server.args.length > 0 ? { args: server.args } : {}),
            ...(server.env && Object.keys(server.env).length > 0 ? { env: server.env } : {}),
        };
    }

    const url = server.url?.trim();
    if (!url) return null;
    return {
        name,
        type: 'http',
        url,
        ...(server.headers && Object.keys(server.headers).length > 0 ? { headers: server.headers } : {}),
    };
}

/**
 * Ensures we have a DooTask personal access token (`dtp_...`) required by DooTask >= 1.11.0 MCP plugin.
 * Lazily mints one via POST /api/accesstoken/create if missing, persists it to storage + Happy server,
 * and gracefully falls back to the login token on older DooTask (< 1.11.0).
 */
export async function ensureDooTaskMcpToken(profile: DooTaskProfile): Promise<string> {
    if (profile.mcpToken && profile.mcpToken.startsWith('dtp_')) {
        return profile.mcpToken;
    }

    const created = await dootaskCreateAccessToken(profile.serverUrl, profile.token, 'Happy MCP', 0);
    if (created?.token) {
        const updated: DooTaskProfile = {
            ...profile,
            mcpToken: created.token,
            mcpTokenId: created.id,
        };
        storage.getState().setDootaskProfile(updated);
        void syncDootaskToServer({
            serverUrl: updated.serverUrl,
            token: updated.token,
            userId: updated.userId,
            username: updated.username,
            avatar: updated.avatar,
            mcpToken: updated.mcpToken ?? null,
            mcpTokenId: updated.mcpTokenId ?? null,
        }).catch(() => {});
        return created.token;
    }

    // Fallback for DooTask < 1.11.0 where /api/accesstoken/create does not exist.
    return profile.token;
}

export interface ComputeNextMcpMemoryParams {
    lockedDooTask: boolean;
    dootaskConnected: boolean;
    enableDooTask: boolean;
    previousDooTaskMemory: boolean;
    githubConnected: boolean;
    enableGitHub: boolean;
    previousGitHubMemory: boolean;
    enabledCustomIds: string[];
    customMcpServers: CustomMcpServer[];
}

export interface NextMcpMemory {
    lastUsedSessionMcpDooTask: boolean;
    lastUsedSessionMcpGitHub: boolean;
    lastUsedSessionMcpIds: string[];
}

/**
 * Computes the persisted "last used" MCP preferences when creating a session.
 * Launching from a DooTask task MUST NOT overwrite `lastUsedSessionMcpDooTask`.
 */
export function computeNextMcpMemory(params: ComputeNextMcpMemoryParams): NextMcpMemory {
    const validIds = new Set(params.customMcpServers.map((s) => s.id));
    const filteredIds = params.enabledCustomIds.filter((id) => validIds.has(id));

    return {
        lastUsedSessionMcpDooTask:
            params.lockedDooTask || !params.dootaskConnected
                ? params.previousDooTaskMemory
                : params.enableDooTask,
        lastUsedSessionMcpGitHub:
            !params.githubConnected
                ? params.previousGitHubMemory
                : params.enableGitHub,
        lastUsedSessionMcpIds: filteredIds,
    };
}

export interface ResolveSessionMcpServersParams {
    enableDooTask: boolean;
    dootaskProfile: DooTaskProfile | null;
    enableGitHub: boolean;
    githubConnected: boolean;
    credentials: AuthCredentials | null;
    customMcpServers: CustomMcpServer[];
    enabledCustomIds: string[];
    passthroughServers?: SpawnMcpServerConfig[];
    resolveDooTaskToken?: (profile: DooTaskProfile) => Promise<string>;
    resolveGitHubToken?: (credentials: AuthCredentials) => Promise<string>;
}

export async function resolveSessionMcpServers(
    params: ResolveSessionMcpServersParams,
): Promise<SpawnMcpServerConfig[]> {
    const resolved: SpawnMcpServerConfig[] = [];
    const seenNames = new Set<string>(['happy']);

    const pushUnique = (srv: SpawnMcpServerConfig | null) => {
        if (!srv) return;
        const key = srv.name.trim();
        if (!key || seenNames.has(key)) return;
        seenNames.add(key);
        resolved.push(srv);
    };

    if (params.enableDooTask && params.dootaskProfile) {
        const getToken = params.resolveDooTaskToken ?? ensureDooTaskMcpToken;
        try {
            const token = await getToken(params.dootaskProfile);
            if (token) {
                pushUnique(buildDooTaskMcpServerConfig(params.dootaskProfile.serverUrl, token));
            }
        } catch (e) {
            console.warn('[SessionMCP] Failed to resolve DooTask MCP token:', e);
        }
    }

    if (params.enableGitHub && params.githubConnected && params.credentials) {
        const getToken = params.resolveGitHubToken ?? fetchGithubToken;
        try {
            const token = await getToken(params.credentials);
            if (token) {
                pushUnique(buildGitHubMcpServerConfig(token));
            }
        } catch (e) {
            console.warn('[SessionMCP] Failed to resolve GitHub MCP token:', e);
        }
    }

    const enabledIdSet = new Set(params.enabledCustomIds);
    for (const custom of params.customMcpServers) {
        if (!enabledIdSet.has(custom.id)) continue;
        pushUnique(toSpawnMcpServerConfig(custom));
    }

    if (params.passthroughServers) {
        for (const extra of params.passthroughServers) {
            pushUnique(extra);
        }
    }

    return resolved;
}

/**
 * Re-attaches DooTask MCP (using the latest `dtp_` token) when resuming, forking, or upgrading
 * an existing DooTask-linked session so it does not lose its DooTask MCP tools.
 */
export async function resolveResumeMcpServers(
    externalContext?: { source?: string } | null,
): Promise<SpawnMcpServerConfig[] | undefined> {
    if (externalContext?.source !== 'dootask') {
        return undefined;
    }
    const profile = storage.getState().dootaskProfile;
    if (!profile) {
        return undefined;
    }
    try {
        const token = await ensureDooTaskMcpToken(profile);
        if (!token) return undefined;
        return [buildDooTaskMcpServerConfig(profile.serverUrl, token)];
    } catch {
        return undefined;
    }
}
