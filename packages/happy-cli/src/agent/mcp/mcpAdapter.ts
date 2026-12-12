/**
 * MCP Adapter - Single source of truth for MCP server configuration
 *
 * Each AI agent requires a different MCP config format:
 * - Claude: HTTP direct  → { type: 'http', url }
 * - Codex:  STDIO bridge → { command, args }
 * - Gemini: HTTP direct  → { type: 'http', url }
 *
 * This module defines a canonical format and adapts it per-agent,
 * so adding a new MCP server only requires a change in one place.
 */

import { join } from 'node:path';
import { projectPath } from '@/projectPath';
import { startHappyServer, type HappyServerInteractiveTools } from '@/claude/utils/startHappyServer';
import { HAPPY_TOOLS_APPROVED_WITHOUT_ASKING } from '@/agent/mcp/happyToolsApproved';
import type { ApiSessionClient } from '@/api/apiSession';
import type { McpServerConfig, McpServerHttpConfig, McpServerStdioConfig } from '@/agent/core/AgentBackend';

/** Canonical MCP server definition - the single source of truth */
type McpServerDefinition =
    | {
        transport: 'http';
        /** HTTP URL of the running MCP server */
        url: string;
        /** Tool names this server provides (without prefix). Empty = auto-discovered by agent */
        toolNames: string[];
        /** Optional HTTP headers (e.g., auth tokens for external servers) */
        headers?: Record<string, string>;
        /** Cleanup function to stop the server */
        stop: () => void;
    }
    | {
        transport: 'stdio';
        /** Executable command for STDIO MCP server */
        command: string;
        /** Command arguments */
        args?: string[];
        /** Extra environment variables */
        env?: Record<string, string>;
        /** Tool names this server provides (without prefix). Empty = auto-discovered by agent */
        toolNames: string[];
        /** Cleanup function to stop the server */
        stop: () => void;
    };

/** Claude-specific MCP server config (supports both HTTP and STDIO) */
type ClaudeMcpServerConfig =
    | {
        type: 'http';
        url: string;
        headers?: Record<string, string>;
    }
    | {
        type: 'stdio';
        command: string;
        args?: string[];
        env?: Record<string, string>;
    };

/** Result of creating all MCP servers - provides per-agent adapted config */
export interface McpContext {
    /** Get MCP config adapted for Claude (HTTP direct + STDIO direct) */
    configForClaude(): Record<string, ClaudeMcpServerConfig>;
    /** Get MCP config adapted for STDIO-based agents (Codex: bridges HTTP via happy-mcp.mjs, passes STDIO directly) */
    configForStdio(): Record<string, McpServerStdioConfig>;
    /** Get MCP config adapted for HTTP-capable ACP agents (Gemini/Antigravity/DeepSeek/Qoder: HTTP + STDIO direct via ACP) */
    configForHttp(): Record<string, McpServerConfig>;
    /** Happy tools the agent may run without asking, prefixed as mcp__happy__<tool> */
    allowedToolNames(): string[];
    /**
     * Normalize a raw tool name to mcp:server:tool format (Codex-style).
     * Returns the prefixed name if the raw name matches a known MCP tool,
     * or the original name if no match is found.
     * Useful for agents (like Gemini) that don't prefix tool names.
     */
    normalizeToolName(rawName: string): string;
    /** Session CLI bridge environment variables published for this session */
    bridgeEnv(): Record<string, string>;
    /** Stop all MCP servers and release resources */
    stop(): void;
}

/** Build the STDIO bridge command path */
const getBridgeCommand = () => join(projectPath(), 'bin', 'happy-mcp.mjs');

/** Adapt a server for Claude: pass HTTP or STDIO directly */
function adaptForClaude(def: McpServerDefinition): ClaudeMcpServerConfig {
    if (def.transport === 'stdio') {
        return {
            type: 'stdio',
            command: def.command,
            ...(def.args && def.args.length > 0 && { args: def.args }),
            ...(def.env && Object.keys(def.env).length > 0 && { env: def.env }),
        };
    }
    return { type: 'http', url: def.url, ...(def.headers && { headers: def.headers }) };
}

/** Adapt a server for STDIO-based agents (Codex): bridge HTTP via happy-mcp.mjs, pass STDIO directly */
function adaptForStdio(def: McpServerDefinition): McpServerStdioConfig {
    if (def.transport === 'stdio') {
        return {
            command: def.command,
            ...(def.args && def.args.length > 0 && { args: def.args }),
            ...(def.env && Object.keys(def.env).length > 0 && { env: def.env }),
        };
    }
    const args = ['--url', def.url];
    if (def.headers) {
        for (const [k, v] of Object.entries(def.headers)) {
            args.push('--header', `${k}: ${v}`);
        }
    }
    return { command: getBridgeCommand(), args };
}

/** Adapt a server for HTTP-capable ACP agents: pass HTTP or STDIO directly via ACP */
function adaptForHttp(def: McpServerDefinition): McpServerConfig {
    if (def.transport === 'stdio') {
        return {
            command: def.command,
            ...(def.args && def.args.length > 0 && { args: def.args }),
            ...(def.env && Object.keys(def.env).length > 0 && { env: def.env }),
        };
    }
    const httpConfig: McpServerHttpConfig = { type: 'http', url: def.url, headers: def.headers || {} };
    return httpConfig;
}

type RawExtraMcpServer =
    | {
        name?: unknown;
        type?: 'http';
        url?: unknown;
        headers?: Record<string, string>;
    }
    | {
        name?: unknown;
        type: 'stdio';
        command?: unknown;
        args?: unknown;
        env?: Record<string, string>;
    };

/**
 * Create the MCP context with all servers started and ready.
 *
 * Usage:
 * ```ts
 * const mcp = await createMcpContext(session);
 * // For Claude:
 * mcpServers: mcp.configForClaude()
 * // For Codex:
 * mcpServers: mcp.configForStdio()
 * // For Gemini (HTTP direct via ACP):
 * mcpServers: mcp.configForHttp()
 * // Cleanup:
 * mcp.stop()
 * ```
 */
export interface CreateMcpContextOptions {
    interactiveTools?: HappyServerInteractiveTools;
    shouldOmitInteractiveTools?: () => boolean;
}

export async function createMcpContext(session: ApiSessionClient, options?: CreateMcpContextOptions): Promise<McpContext> {
    const happyServer = await startHappyServer(session, options);

    const servers: Record<string, McpServerDefinition> = {
        happy: {
            transport: 'http',
            url: happyServer.url,
            toolNames: happyServer.toolNames,
            stop: () => happyServer.stop(),
        },
    };

    // Merge extra MCP servers from environment (e.g., DooTask, GitHub, user-configured HTTP/STDIO MCPs)
    const extraServersJson = process.env.HAPPY_EXTRA_MCP_SERVERS;
    if (extraServersJson) {
        try {
            const extraServers: RawExtraMcpServer[] = JSON.parse(extraServersJson);
            if (Array.isArray(extraServers)) {
                for (const srv of extraServers) {
                    if (!srv || typeof srv !== 'object') continue;
                    const name = typeof srv.name === 'string' ? srv.name.trim() : '';
                    // Never allow external servers to shadow the built-in happy server
                    if (!name || name === 'happy') continue;

                    if (srv.type === 'stdio') {
                        const command = typeof srv.command === 'string' ? srv.command.trim() : '';
                        if (!command) continue;
                        const args = Array.isArray(srv.args)
                            ? srv.args.filter((a): a is string => typeof a === 'string')
                            : undefined;
                        const env = srv.env && typeof srv.env === 'object' ? srv.env : undefined;
                        servers[name] = {
                            transport: 'stdio',
                            command,
                            args,
                            env,
                            toolNames: [],  // External MCP — tools discovered by agent, not whitelisted
                            stop: () => {},
                        };
                    } else if ('url' in srv && typeof srv.url === 'string' && srv.url.trim()) {
                        servers[name] = {
                            transport: 'http',
                            url: srv.url.trim(),
                            toolNames: [],  // External MCP — tools discovered by agent, not whitelisted
                            headers: srv.headers && typeof srv.headers === 'object' ? srv.headers : undefined,
                            stop: () => {},  // No lifecycle management for external servers
                        };
                    }
                }
            }
        } catch (e) {
            console.warn('Failed to parse HAPPY_EXTRA_MCP_SERVERS:', e);
        }
    }

    return {
        configForClaude() {
            const result: Record<string, ClaudeMcpServerConfig> = {};
            for (const [name, def] of Object.entries(servers)) {
                result[name] = adaptForClaude(def);
            }
            return result;
        },

        configForStdio() {
            const result: Record<string, McpServerStdioConfig> = {};
            for (const [name, def] of Object.entries(servers)) {
                result[name] = adaptForStdio(def);
            }
            return result;
        },

        configForHttp() {
            const result: Record<string, McpServerConfig> = {};
            for (const [name, def] of Object.entries(servers)) {
                result[name] = adaptForHttp(def);
            }
            return result;
        },

        allowedToolNames() {
            // Only the Happy tools that never ask: the agent runs whatever is on this list
            // without consulting our permission callback, so listing every Happy tool here
            // let orchestrator_exec and _transfer run unasked. External servers' tools are
            // auto-discovered and left to the normal permission flow.
            return servers.happy.toolNames
                .filter(tool => HAPPY_TOOLS_APPROVED_WITHOUT_ASKING.includes(tool))
                .map(tool => `mcp__happy__${tool}`);
        },

        normalizeToolName(rawName: string): string {
            // Build reverse lookup: raw tool name → mcp:server:tool
            for (const [name, def] of Object.entries(servers)) {
                if (def.toolNames.includes(rawName)) {
                    return `mcp:${name}:${rawName}`;
                }
            }
            return rawName;
        },

        bridgeEnv() {
            return { ...(happyServer.bridgeEnv ?? {}) };
        },

        stop() {
            for (const def of Object.values(servers)) {
                def.stop();
            }
        },
    };
}
