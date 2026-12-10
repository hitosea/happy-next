import { randomUUID } from 'node:crypto';
import axios from 'axios';
import {
    BotItemAskSchema,
    BotItemBodyEnvelopeSchema,
    fenceQuotedSessionData,
    stripMarkdownForPush,
    type BotAgentFlavor,
    type BotItemAsk,
    type BotItemBodyEnvelope,
    type BotItemLink,
    type BotItemStatus,
    type BotLifecycleEventType,
    type BotRunMode,
    type BotWatchMode,
} from 'happy-wire';
import {
    decodeBase64,
    decryptWithDataKey,
    encodeBase64,
    encryptWithDataKey,
} from '@/api/encryption';
import { configuration } from '@/configuration';
import {
    openFromBotDomain,
    openSessionKeyForBots,
    sealForBotDomain,
} from './botDomainKey';
import {
    BotWorkspaceSync,
    createHttpBotWorkspaceKvTransport,
    type BotMemoryMutationResult,
} from './botWorkspaceSync';

export interface ServerSessionRow {
    id: string;
    seq: number;
    active: boolean;
    activeAt: number;
    lastMessageAt: number | null;
    metadata: string;
    agentState: string | null;
    botDataKey?: string | null;
    botWatch?: {
        botId: string;
        botSlug: string;
        mode: string;
        manageState: string;
        observerCount: number;
    } | null;
}

export interface ServerMessageRow {
    id: string;
    seq: number;
    content: unknown;
    sentBy: string | null;
    sentByName: string | null;
    createdAt: number;
}

export interface ServerBotItemRow {
    id: string;
    botId: string;
    seq: number;
    status: string;
    linkedSessionId: string | null;
    version: number;
    sealedBody: string;
    createdAt: number;
    updatedAt: number;
    events?: Array<{
        id: string;
        kind: string;
        authorKind: string;
        mailState: string;
        sealedPayload: string;
        createdAt: number;
    }>;
}

export interface BotControlTransport {
    listSessions(params?: { limit?: number }): Promise<ServerSessionRow[]>;
    getSessionMessages(sessionId: string, params?: { limit?: number; afterSeq?: number }): Promise<ServerMessageRow[]>;
    spawnSession(params: {
        machineId: string;
        directory: string;
        agent?: BotAgentFlavor;
        modelMode?: string;
        useWorktree?: boolean;
    }): Promise<{ sessionId: string }>;
    sendManagedSessionMessage(params: {
        botId: string;
        sessionId: string;
        content: string;
        localId: string;
    }): Promise<{ ok: boolean; autoTurnCount: number; maxAutoTurns: number; messageId?: string }>;
    abortSession(sessionId: string): Promise<{ ok: boolean }>;
    upsertWatch(params: {
        botId: string;
        sessionId: string;
        mode: BotWatchMode;
        events?: BotLifecycleEventType[];
        forceTransfer?: boolean;
    }): Promise<unknown>;
    deleteWatch(params: { botId: string; sessionId: string }): Promise<void>;
    listItems(params: { botId: string; status?: BotItemStatus }): Promise<ServerBotItemRow[]>;
    createItem(params: {
        botId: string;
        status: BotItemStatus;
        linkedSessionId?: string | null;
        sealedBody: string;
    }): Promise<ServerBotItemRow>;
    updateItem(params: {
        botId: string;
        itemId: string;
        status?: BotItemStatus;
        linkedSessionId?: string | null;
        sealedBody?: string;
        expectedVersion?: number;
    }): Promise<ServerBotItemRow>;
    createItemEvent(params: {
        botId: string;
        itemId: string;
        kind: 'comment' | 'ask' | 'answer' | 'status';
        authorKind: 'bot' | 'owner' | 'system';
        requestId?: string;
        sealedPayload: string;
        pushPreview?: { title?: string; body: string };
    }): Promise<{ item: ServerBotItemRow; event: { id: string } }>;
}

export function createHttpBotControlTransport(opts: {
    token: string;
    serverUrl?: string;
    rpcCall?: (method: string, params: unknown) => Promise<unknown>;
}): BotControlTransport {
    const serverUrl = opts.serverUrl ?? configuration.serverUrl;
    const headers = {
        Authorization: `Bearer ${opts.token}`,
        'Content-Type': 'application/json',
    };

    return {
        async listSessions(params) {
            const res = await axios.get(`${serverUrl}/v1/sessions`, {
                headers,
                params: { limit: params?.limit ?? 150 },
                timeout: 20_000,
            });
            return Array.isArray(res.data?.sessions) ? res.data.sessions : [];
        },
        async getSessionMessages(sessionId, params) {
            const res = await axios.get(
                `${serverUrl}/v3/sessions/${encodeURIComponent(sessionId)}/messages`,
                {
                    headers,
                    params: {
                        limit: params?.limit ?? 20,
                        ...(params?.afterSeq !== undefined ? { after_seq: params.afterSeq } : {}),
                    },
                    timeout: 20_000,
                },
            );
            return Array.isArray(res.data?.messages) ? res.data.messages : [];
        },
        async spawnSession(params) {
            if (opts.rpcCall) {
                const raw = (await opts.rpcCall(`${params.machineId}:spawn-happy-session`, {
                    directory: params.directory,
                    agent: params.agent,
                    model: params.modelMode,
                    useWorktree: params.useWorktree,
                })) as { sessionId?: string; type?: string; errorMessage?: string } | null;
                if (raw?.sessionId) {
                    return { sessionId: raw.sessionId };
                }
                throw new Error(raw?.errorMessage ?? 'Failed to spawn session on target machine');
            }
            const res = await axios.post(
                `${serverUrl}/v1/sessions/spawn`,
                {
                    machineId: params.machineId,
                    params: JSON.stringify({
                        directory: params.directory,
                        agent: params.agent,
                        model: params.modelMode,
                        useWorktree: params.useWorktree,
                    }),
                },
                { headers, timeout: 35_000 },
            );
            const sessionId = res.data?.result?.sessionId;
            if (!sessionId) {
                throw new Error(res.data?.error ?? 'Target machine did not return a sessionId');
            }
            return { sessionId };
        },
        async sendManagedSessionMessage(params) {
            const res = await axios.post(
                `${serverUrl}/v1/bots/${encodeURIComponent(params.botId)}/sessions/${encodeURIComponent(params.sessionId)}/send`,
                {
                    content: params.content,
                    localId: params.localId,
                    trackCliDelivery: true,
                },
                { headers, timeout: 20_000 },
            );
            return {
                ok: Boolean(res.data?.ok),
                autoTurnCount: res.data?.autoTurnCount ?? 0,
                maxAutoTurns: res.data?.maxAutoTurns ?? 6,
                messageId: res.data?.message?.id,
            };
        },
        async abortSession(sessionId) {
            if (!opts.rpcCall) {
                throw new Error('Session abort RPC is unavailable in this context');
            }
            await opts.rpcCall(`${sessionId}:abort`, {});
            return { ok: true };
        },
        async upsertWatch(params) {
            const res = await axios.put(
                `${serverUrl}/v1/bots/${encodeURIComponent(params.botId)}/watches/${encodeURIComponent(params.sessionId)}`,
                {
                    mode: params.mode,
                    ...(params.events ? { events: params.events } : {}),
                    ...(params.forceTransfer ? { forceTransfer: true } : {}),
                },
                { headers, timeout: 15_000 },
            );
            return res.data?.watch;
        },
        async deleteWatch(params) {
            await axios.delete(
                `${serverUrl}/v1/bots/${encodeURIComponent(params.botId)}/watches/${encodeURIComponent(params.sessionId)}`,
                { headers, timeout: 15_000 },
            );
        },
        async listItems(params) {
            const res = await axios.get(
                `${serverUrl}/v1/bots/${encodeURIComponent(params.botId)}/items`,
                {
                    headers,
                    params: {
                        ...(params.status ? { status: params.status } : {}),
                        includeEvents: true,
                    },
                    timeout: 15_000,
                },
            );
            return Array.isArray(res.data?.items) ? res.data.items : [];
        },
        async createItem(params) {
            const res = await axios.post(
                `${serverUrl}/v1/bots/${encodeURIComponent(params.botId)}/items`,
                {
                    status: params.status,
                    linkedSessionId: params.linkedSessionId ?? null,
                    sealedBody: params.sealedBody,
                },
                { headers, timeout: 15_000 },
            );
            return res.data.item;
        },
        async updateItem(params) {
            const res = await axios.patch(
                `${serverUrl}/v1/bots/${encodeURIComponent(params.botId)}/items/${encodeURIComponent(params.itemId)}`,
                {
                    ...(params.status !== undefined ? { status: params.status } : {}),
                    ...(params.linkedSessionId !== undefined ? { linkedSessionId: params.linkedSessionId } : {}),
                    ...(params.sealedBody !== undefined ? { sealedBody: params.sealedBody } : {}),
                    ...(params.expectedVersion !== undefined ? { expectedVersion: params.expectedVersion } : {}),
                },
                { headers, timeout: 15_000 },
            );
            return res.data.item;
        },
        async createItemEvent(params) {
            const res = await axios.post(
                `${serverUrl}/v1/bots/${encodeURIComponent(params.botId)}/items/${encodeURIComponent(params.itemId)}/events`,
                {
                    kind: params.kind,
                    authorKind: params.authorKind,
                    ...(params.requestId ? { requestId: params.requestId } : {}),
                    sealedPayload: params.sealedPayload,
                    ...(params.pushPreview ? { pushPreview: params.pushPreview } : {}),
                },
                { headers, timeout: 15_000 },
            );
            return res.data;
        },
    };
}

function extractCiphertext(content: unknown): string | null {
    if (typeof content === 'string') {
        return content;
    }
    if (
        content &&
        typeof content === 'object' &&
        (content as { t?: unknown }).t === 'encrypted' &&
        typeof (content as { c?: unknown }).c === 'string'
    ) {
        return (content as { c: string }).c;
    }
    return null;
}

function summarizeDecryptedMessage(decrypted: unknown): string {
    if (typeof decrypted === 'string') {
        return decrypted;
    }
    if (!decrypted || typeof decrypted !== 'object') {
        return '';
    }
    const obj = decrypted as Record<string, any>;
    const role = typeof obj.role === 'string' ? obj.role : 'unknown';
    const body = obj.content;
    if (typeof body === 'string') {
        return `[${role}] ${body}`;
    }
    if (body && typeof body === 'object') {
        if (typeof body.text === 'string') {
            return `[${role}] ${body.text}`;
        }
        if (typeof body.data?.text === 'string') {
            return `[${role}] ${body.data.text}`;
        }
        if (typeof body.data?.message?.content === 'string') {
            return `[${role}] ${body.data.message.content}`;
        }
        if (Array.isArray(body.data?.message?.content)) {
            const text = body.data.message.content
                .map((b: any) => (typeof b?.text === 'string' ? b.text : ''))
                .filter(Boolean)
                .join('\n');
            if (text) return `[${role}] ${text}`;
        }
    }
    return `[${role}] ${JSON.stringify(decrypted).slice(0, 600)}`;
}

export interface BotControlServiceOptions {
    botId: string;
    botSlug: string;
    runMode?: BotRunMode;
    defaultAgent?: BotAgentFlavor;
    loadBotDomainKey: () => Promise<Uint8Array>;
    transport: BotControlTransport;
    workspaceSync?: BotWorkspaceSync;
    token?: string;
}

/**
 * Transport-agnostic business service backing all 8 Happy Bot MCP tools
 * (and reusable by a thin `happy bot ...` CLI wrapper without duplicating logic).
 */
export class BotControlService {
    readonly botId: string;
    readonly botSlug: string;
    readonly runMode: BotRunMode;
    private readonly defaultAgent: BotAgentFlavor;
    private readonly loadBotDomainKey: () => Promise<Uint8Array>;
    private readonly transport: BotControlTransport;
    private readonly workspace: BotWorkspaceSync;

    constructor(opts: BotControlServiceOptions) {
        this.botId = opts.botId;
        this.botSlug = opts.botSlug;
        this.runMode = opts.runMode ?? 'normal';
        this.defaultAgent = opts.defaultAgent ?? 'claude';
        this.loadBotDomainKey = opts.loadBotDomainKey;
        this.transport = opts.transport;
        this.workspace =
            opts.workspaceSync ??
            new BotWorkspaceSync({
                botId: opts.botId,
                botSlug: opts.botSlug,
                loadBotDomainKey: opts.loadBotDomainKey,
                kvTransport: opts.token ? createHttpBotWorkspaceKvTransport(opts.token) : undefined,
            });
    }

    private assertWritable(toolName: string): void {
        if (this.runMode !== 'normal') {
            throw new Error(`Tool "${toolName}" write operation is forbidden in runMode="${this.runMode}"`);
        }
    }

    private async resolveSessionKey(sessionId: string): Promise<{
        session: ServerSessionRow;
        sessionKey: Uint8Array;
    }> {
        const [botDomainKey, sessions] = await Promise.all([
            this.loadBotDomainKey(),
            this.transport.listSessions({ limit: 500 }),
        ]);
        const session = sessions.find((s) => s.id === sessionId);
        if (!session) {
            throw new Error(`Session "${sessionId}" not found`);
        }
        if (!session.botDataKey) {
            throw new Error(`Session "${sessionId}" is private (no botDataKey) and inaccessible to Bots`);
        }
        const sessionKey = openSessionKeyForBots(session.botDataKey, botDomainKey);
        if (!sessionKey) {
            throw new Error(`Unable to decrypt botDataKey for session "${sessionId}"`);
        }
        return { session, sessionKey };
    }

    async listSessions(params: {
        machineId?: string;
        activeOnly?: boolean;
        limit?: number;
    } = {}) {
        const [botDomainKey, rows] = await Promise.all([
            this.loadBotDomainKey(),
            this.transport.listSessions({ limit: Math.max(params.limit ?? 50, 150) }),
        ]);

        const visible: Array<{
            sessionId: string;
            active: boolean;
            activeAt: number;
            lastMessageAt: number | null;
            machineId: string | null;
            host: string | null;
            path: string | null;
            flavor: string | null;
            name: string | null;
            botWatch: ServerSessionRow['botWatch'];
        }> = [];

        for (const row of rows) {
            // Cryptographic isolation: private sessions (`botDataKey == null`) are silently excluded
            if (!row.botDataKey) {
                continue;
            }
            if (params.activeOnly && !row.active) {
                continue;
            }
            const sessionKey = openSessionKeyForBots(row.botDataKey, botDomainKey);
            if (!sessionKey) {
                continue;
            }

            let meta: Record<string, any> | null = null;
            try {
                meta = decryptWithDataKey(decodeBase64(row.metadata), sessionKey) as Record<string, any> | null;
            } catch {
                meta = null;
            }

            const machineId = typeof meta?.machineId === 'string' ? meta.machineId : null;
            if (params.machineId && machineId !== params.machineId) {
                continue;
            }

            visible.push({
                sessionId: row.id,
                active: row.active,
                activeAt: row.activeAt,
                lastMessageAt: row.lastMessageAt,
                machineId,
                host: typeof meta?.host === 'string' ? meta.host : null,
                path: typeof meta?.path === 'string' ? meta.path : null,
                flavor: typeof meta?.flavor === 'string' ? meta.flavor : null,
                name: typeof meta?.name === 'string' ? meta.name : (typeof meta?.summary?.text === 'string' ? meta.summary.text : null),
                botWatch: row.botWatch ?? null,
            });
        }

        const limit = params.limit ?? 50;
        return {
            sessions: visible.slice(0, limit),
            totalVisible: visible.length,
        };
    }

    async readSession(params: { sessionId: string; limit?: number; afterSeq?: number }) {
        const { sessionKey } = await this.resolveSessionKey(params.sessionId);
        const messages = await this.transport.getSessionMessages(params.sessionId, {
            limit: params.limit ?? 20,
            afterSeq: params.afterSeq,
        });

        const ordered = [...messages].sort((a, b) => a.seq - b.seq);
        const lines: string[] = [];
        for (const msg of ordered) {
            const cipher = extractCiphertext(msg.content);
            if (!cipher) continue;
            try {
                const decrypted = decryptWithDataKey(decodeBase64(cipher), sessionKey);
                const text = summarizeDecryptedMessage(decrypted);
                if (text) {
                    lines.push(`(seq=${msg.seq}) ${text}`);
                }
            } catch {
                lines.push(`(seq=${msg.seq}) [undecryptable message]`);
            }
        }

        const fenced = fenceQuotedSessionData(
            params.sessionId,
            lines.length > 0 ? lines.join('\n') : '(no messages)',
        );

        return {
            sessionId: params.sessionId,
            messageCount: ordered.length,
            latestSeq: ordered.length > 0 ? ordered[ordered.length - 1].seq : (params.afterSeq ?? 0),
            fencedTranscript: fenced,
        };
    }

    async createSession(params: {
        machineId: string;
        directory: string;
        agent?: BotAgentFlavor;
        modelMode?: string;
        useWorktree?: boolean;
        autoManage?: boolean;
    }) {
        this.assertWritable('session_create');
        const spawned = await this.transport.spawnSession({
            machineId: params.machineId,
            directory: params.directory,
            agent: params.agent ?? this.defaultAgent,
            modelMode: params.modelMode,
            useWorktree: params.useWorktree,
        });

        let watch: unknown = null;
        if (params.autoManage !== false) {
            watch = await this.transport.upsertWatch({
                botId: this.botId,
                sessionId: spawned.sessionId,
                mode: 'manage',
            });
        }

        return {
            sessionId: spawned.sessionId,
            managed: params.autoManage !== false,
            watch,
        };
    }

    async controlSession(params: {
        sessionId: string;
        action: 'send' | 'abort';
        message?: string;
    }) {
        this.assertWritable('session_control');

        if (params.action === 'abort') {
            return this.transport.abortSession(params.sessionId);
        }

        if (!params.message || !params.message.trim()) {
            throw new Error('`message` is required when action="send"');
        }

        const { sessionKey } = await this.resolveSessionKey(params.sessionId);
        const wireRecord = {
            role: 'user',
            content: {
                type: 'text',
                text: params.message,
            },
            meta: {
                sentFrom: 'bot',
                botId: this.botId,
                botSlug: this.botSlug,
            },
        };
        const encrypted = encodeBase64(encryptWithDataKey(wireRecord, sessionKey));

        return this.transport.sendManagedSessionMessage({
            botId: this.botId,
            sessionId: params.sessionId,
            content: encrypted,
            localId: `bot-${this.botId}-${randomUUID()}`,
        });
    }

    async watchSession(params: {
        sessionId: string;
        action: 'watch' | 'unwatch';
        mode?: BotWatchMode;
        events?: BotLifecycleEventType[];
        forceTransfer?: boolean;
    }) {
        this.assertWritable('session_watch');
        if (params.action === 'unwatch') {
            await this.transport.deleteWatch({ botId: this.botId, sessionId: params.sessionId });
            return { ok: true, action: 'unwatch', sessionId: params.sessionId };
        }
        const watch = await this.transport.upsertWatch({
            botId: this.botId,
            sessionId: params.sessionId,
            mode: params.mode ?? 'observe',
            events: params.events,
            forceTransfer: params.forceTransfer,
        });
        return { ok: true, action: 'watch', watch };
    }

    async manageItem(params: {
        action: 'list' | 'create' | 'update' | 'done';
        itemId?: string;
        status?: BotItemStatus;
        title?: string;
        description?: string;
        doneMeans?: string;
        waitReason?: string;
        linkedSessionId?: string | null;
        links?: BotItemLink[];
        expectedVersion?: number;
    }) {
        const botDomainKey = await this.loadBotDomainKey();

        if (params.action === 'list') {
            const rawItems = await this.transport.listItems({
                botId: this.botId,
                status: params.status,
            });
            return {
                items: rawItems.map((item) => ({
                    id: item.id,
                    seq: item.seq,
                    status: item.status,
                    linkedSessionId: item.linkedSessionId,
                    version: item.version,
                    body: openFromBotDomain<BotItemBodyEnvelope>(item.sealedBody, botDomainKey),
                    updatedAt: item.updatedAt,
                })),
            };
        }

        this.assertWritable('bot_item');

        if (params.action === 'create') {
            if (!params.title?.trim()) {
                throw new Error('`title` is required when action="create"');
            }
            const body = BotItemBodyEnvelopeSchema.parse({
                title: params.title,
                description: params.description,
                doneMeans: params.doneMeans,
                waitReason: params.waitReason,
                links: params.links ?? [],
            });
            const created = await this.transport.createItem({
                botId: this.botId,
                status: params.status ?? 'working',
                linkedSessionId: params.linkedSessionId ?? null,
                sealedBody: sealForBotDomain(body, botDomainKey),
            });
            return { id: created.id, seq: created.seq, status: created.status, version: created.version, body };
        }

        if (!params.itemId) {
            throw new Error(`\`itemId\` is required when action="${params.action}"`);
        }

        let sealedBody: string | undefined;
        if (
            params.title !== undefined ||
            params.description !== undefined ||
            params.doneMeans !== undefined ||
            params.waitReason !== undefined ||
            params.links !== undefined
        ) {
            const body = BotItemBodyEnvelopeSchema.parse({
                title: params.title ?? 'Untitled item',
                description: params.description,
                doneMeans: params.doneMeans,
                waitReason: params.waitReason,
                links: params.links ?? [],
            });
            sealedBody = sealForBotDomain(body, botDomainKey);
        }

        const updated = await this.transport.updateItem({
            botId: this.botId,
            itemId: params.itemId,
            status: params.action === 'done' ? 'done' : params.status,
            linkedSessionId: params.linkedSessionId,
            sealedBody,
            expectedVersion: params.expectedVersion,
        });

        return {
            id: updated.id,
            seq: updated.seq,
            status: updated.status,
            version: updated.version,
        };
    }

    async askUser(params: { itemId: string; summary?: string; questions: BotItemAsk['questions'] }) {
        this.assertWritable('bot_ask_user');

        const parsedAsk = BotItemAskSchema.parse({
            summary: params.summary,
            questions: params.questions,
        });

        const botDomainKey = await this.loadBotDomainKey();
        const sealedPayload = sealForBotDomain({ kind: 'ask', ask: parsedAsk }, botDomainKey);

        const firstQuestion = parsedAsk.questions[0]?.question ?? 'Needs your input';
        const pushBody = stripMarkdownForPush(parsedAsk.summary || firstQuestion, 200);

        const result = await this.transport.createItemEvent({
            botId: this.botId,
            itemId: params.itemId,
            kind: 'ask',
            authorKind: 'bot',
            requestId: `ask-${randomUUID()}`,
            sealedPayload,
            pushPreview: {
                title: `@${this.botSlug} needs your decision`,
                body: pushBody,
            },
        });

        return {
            ok: true,
            itemId: params.itemId,
            eventId: result.event.id,
            status: result.item.status,
        };
    }

    async manageMemory(params: {
        action: 'read' | 'append' | 'forget' | 'undo';
        target?: 'memory' | 'soul';
        content?: string;
        lineToForget?: string;
    }): Promise<{ ok: true; content: string } | BotMemoryMutationResult> {
        if (params.action === 'read') {
            const res = await this.workspace.read(params.target ?? 'memory');
            return { ok: true, content: res.content };
        }

        this.assertWritable('bot_memory');

        if (params.action === 'append') {
            if (!params.content?.trim()) {
                throw new Error('`content` is required when action="append"');
            }
            return this.workspace.append({
                target: params.target ?? 'memory',
                content: params.content,
            });
        }

        if (params.action === 'forget') {
            if (!params.lineToForget?.trim()) {
                throw new Error('`lineToForget` is required when action="forget"');
            }
            return this.workspace.forget(params.lineToForget);
        }

        return this.workspace.undoMemory();
    }
}
