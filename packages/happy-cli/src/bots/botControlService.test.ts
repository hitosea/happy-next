import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    decodeBase64,
    decryptWithDataKey,
    encodeBase64,
    encryptWithDataKey,
    getRandomBytes,
} from '@/api/encryption';
import { HAPPY_TOOLS_APPROVED_WITHOUT_ASKING } from '@/agent/mcp/happyToolsApproved';
import {
    clearBotDomainKeyCache,
    loadBotDomainKey,
    openFromBotDomain,
    openSessionKeyForBots,
    sealForBotDomain,
    sealSessionKeyForBots,
} from './botDomainKey';
import {
    BotControlService,
    type BotControlTransport,
    type ServerBotItemRow,
    type ServerMessageRow,
    type ServerSessionRow,
} from './botControlService';
import {
    BotWorkspaceSync,
    buildBotPreamble,
    type BotKvItem,
    type BotWorkspaceKvTransport,
} from './botWorkspaceSync';
import {
    BOT_MCP_TOOL_NAMES,
    BOT_READONLY_MCP_TOOL_NAMES,
    getBotToolsForRunMode,
} from './mcpToolSchemas';
import { formatBotWakeupPrompt } from './botWakeup';

function createMemoryKv(): BotWorkspaceKvTransport {
    const store = new Map<string, { value: string; version: number }>();
    return {
        async get(key: string): Promise<BotKvItem | null> {
            const entry = store.get(key);
            return entry ? { key, value: entry.value, version: entry.version } : null;
        },
        async mutate(mutations) {
            const results: Array<{ key: string; version: number }> = [];
            for (const m of mutations) {
                const existing = store.get(m.key);
                const nextVersion = existing ? existing.version + 1 : 1;
                if (m.value === null) {
                    store.delete(m.key);
                } else {
                    store.set(m.key, { value: m.value, version: nextVersion });
                }
                results.push({ key: m.key, version: nextVersion });
            }
            return { success: true, results };
        },
    };
}

describe('botDomainKey & encryption helpers', () => {
    beforeEach(() => {
        clearBotDomainKeyCache();
    });

    it('seals and opens arbitrary payloads and 32-byte session keys with botDomainKey', () => {
        const domainKey = getRandomBytes(32);
        const wrongKey = getRandomBytes(32);
        const sessionKey = getRandomBytes(32);

        const sealedObj = sealForBotDomain({ title: 'Fix CI', ok: true }, domainKey);
        expect(sealedObj.startsWith('e2e1:')).toBe(true);
        expect(openFromBotDomain<{ title: string; ok: boolean }>(sealedObj, domainKey)).toEqual({
            title: 'Fix CI',
            ok: true,
        });
        expect(openFromBotDomain(sealedObj, wrongKey)).toBeNull();

        const botDataKey = sealSessionKeyForBots(sessionKey, domainKey);
        const openedKey = openSessionKeyForBots(botDataKey, domainKey);
        expect(openedKey).not.toBeNull();
        expect(Buffer.from(openedKey!)).toEqual(Buffer.from(sessionKey));
        expect(openSessionKeyForBots(null, domainKey)).toBeNull();
        expect(openSessionKeyForBots(botDataKey, wrongKey)).toBeNull();
    });

    it('derives deterministic 32-byte botDomainKey for legacy credentials', async () => {
        const secret = getRandomBytes(32);
        const k1 = await loadBotDomainKey({
            token: 'tok-1',
            encryption: { type: 'legacy', secret },
        });
        clearBotDomainKeyCache();
        const k2 = await loadBotDomainKey({
            token: 'tok-1',
            encryption: { type: 'legacy', secret },
        });
        expect(k1.length).toBe(32);
        expect(Buffer.from(k1)).toEqual(Buffer.from(k2));
    });
});

describe('MCP tool schemas & allowlist', () => {
    it('registers 8 tools in normal, 4 read-only in look_around, and 0 in tidy_up', () => {
        expect(getBotToolsForRunMode('normal')).toEqual(BOT_MCP_TOOL_NAMES);
        expect(BOT_MCP_TOOL_NAMES).toHaveLength(8);
        expect(getBotToolsForRunMode('look_around')).toEqual(BOT_READONLY_MCP_TOOL_NAMES);
        expect(BOT_READONLY_MCP_TOOL_NAMES).toHaveLength(4);
        expect(getBotToolsForRunMode('tidy_up')).toEqual([]);

        // All 8 Bot MCP tools must be auto-approved across all 7 Agents
        for (const toolName of BOT_MCP_TOOL_NAMES) {
            expect(HAPPY_TOOLS_APPROVED_WITHOUT_ASKING).toContain(toolName);
        }
    });
});

describe('BotControlService & BotWorkspaceSync', () => {
    let tempDir: string;
    let domainKey: Uint8Array;
    let publicSessionKey: Uint8Array;

    beforeEach(() => {
        tempDir = mkdtempSync(join(tmpdir(), 'happy-bot-test-'));
        domainKey = getRandomBytes(32);
        publicSessionKey = getRandomBytes(32);
    });

    afterEach(() => {
        rmSync(tempDir, { recursive: true, force: true });
    });

    function buildFixture(runMode: 'normal' | 'look_around' | 'tidy_up' = 'normal') {
        const sentMessages: Array<{ botId: string; sessionId: string; content: string; localId: string }> = [];
        const upsertedWatches: Array<any> = [];
        const createdItems: ServerBotItemRow[] = [];
        const createdEvents: Array<any> = [];

        const publicSession: ServerSessionRow = {
            id: 'sess-public',
            seq: 2,
            active: true,
            activeAt: Date.now(),
            lastMessageAt: Date.now(),
            metadata: encodeBase64(
                encryptWithDataKey(
                    {
                        machineId: 'linux-box',
                        host: 'dev-linux',
                        path: '/workspace/happy-next',
                        flavor: 'claude',
                        name: 'Backend refactor',
                    },
                    publicSessionKey,
                ),
            ),
            agentState: null,
            botDataKey: sealSessionKeyForBots(publicSessionKey, domainKey),
            botWatch: {
                botId: 'bot-1',
                botSlug: 'scout',
                mode: 'manage',
                manageState: 'active',
                observerCount: 0,
            },
        };

        const privateSession: ServerSessionRow = {
            id: 'sess-private',
            seq: 1,
            active: true,
            activeAt: Date.now(),
            lastMessageAt: Date.now(),
            metadata: encodeBase64(encryptWithDataKey({ name: 'Top secret' }, getRandomBytes(32))),
            agentState: null,
            botDataKey: null,
            botWatch: null,
        };

        const publicMessages: ServerMessageRow[] = [
            {
                id: 'm1',
                seq: 1,
                content: {
                    t: 'encrypted',
                    c: encodeBase64(
                        encryptWithDataKey(
                            { role: 'user', content: { type: 'text', text: 'Run tests please' } },
                            publicSessionKey,
                        ),
                    ),
                },
                sentBy: 'acc-1',
                sentByName: 'Owner',
                createdAt: 1000,
            },
            {
                id: 'm2',
                seq: 2,
                content: {
                    t: 'encrypted',
                    c: encodeBase64(
                        encryptWithDataKey(
                            { role: 'agent', content: { type: 'text', text: 'All 42 tests passed!' } },
                            publicSessionKey,
                        ),
                    ),
                },
                sentBy: null,
                sentByName: null,
                createdAt: 2000,
            },
        ];

        const transport: BotControlTransport = {
            listSessions: vi.fn(async () => [publicSession, privateSession]),
            getSessionMessages: vi.fn(async (sessionId) => (sessionId === 'sess-public' ? publicMessages : [])),
            spawnSession: vi.fn(async () => ({ sessionId: 'sess-spawned' })),
            sendManagedSessionMessage: vi.fn(async (params) => {
                sentMessages.push(params);
                return { ok: true, autoTurnCount: 1, maxAutoTurns: 6, messageId: 'msg-sent-1' };
            }),
            abortSession: vi.fn(async () => ({ ok: true })),
            upsertWatch: vi.fn(async (params) => {
                upsertedWatches.push(params);
                return { ...params, id: 'watch-1' };
            }),
            deleteWatch: vi.fn(async () => undefined),
            listItems: vi.fn(async () => createdItems),
            createItem: vi.fn(async (params) => {
                const row: ServerBotItemRow = {
                    id: `item-${createdItems.length + 1}`,
                    botId: params.botId,
                    seq: createdItems.length + 1,
                    status: params.status,
                    linkedSessionId: params.linkedSessionId ?? null,
                    version: 1,
                    sealedBody: params.sealedBody,
                    createdAt: Date.now(),
                    updatedAt: Date.now(),
                };
                createdItems.push(row);
                return row;
            }),
            updateItem: vi.fn(async (params) => {
                const existing = createdItems.find((i) => i.id === params.itemId)!;
                if (params.status) existing.status = params.status;
                if (params.sealedBody) existing.sealedBody = params.sealedBody;
                existing.version += 1;
                return existing;
            }),
            createItemEvent: vi.fn(async (params) => {
                createdEvents.push(params);
                const item = createdItems.find((i) => i.id === params.itemId)!;
                if (params.kind === 'ask') item.status = 'needs_you';
                return { item, event: { id: `evt-${createdEvents.length}` } };
            }),
        };

        const kv = createMemoryKv();
        const workspaceSync = new BotWorkspaceSync({
            botId: 'bot-1',
            botSlug: 'scout',
            loadBotDomainKey: async () => domainKey,
            kvTransport: kv,
            baseDir: join(tempDir, 'machine-a'),
        });

        const service = new BotControlService({
            botId: 'bot-1',
            botSlug: 'scout',
            runMode,
            loadBotDomainKey: async () => domainKey,
            transport,
            workspaceSync,
        });

        return { service, transport, workspaceSync, kv, sentMessages, upsertedWatches, createdItems, createdEvents };
    }

    it('lists only non-private sessions and reads messages inside <quoted_session_data> fence', async () => {
        const { service } = buildFixture('normal');

        const listed = await service.listSessions();
        expect(listed.totalVisible).toBe(1);
        expect(listed.sessions[0]).toMatchObject({
            sessionId: 'sess-public',
            machineId: 'linux-box',
            name: 'Backend refactor',
            flavor: 'claude',
        });

        const read = await service.readSession({ sessionId: 'sess-public', limit: 10 });
        expect(read.messageCount).toBe(2);
        expect(read.fencedTranscript).toContain('<quoted_session_data source="session:sess-public"');
        expect(read.fencedTranscript).toContain('All 42 tests passed!');
        expect(read.fencedTranscript).toContain('</quoted_session_data>');

        // Private session is strictly inaccessible
        await expect(service.readSession({ sessionId: 'sess-private' })).rejects.toThrow(/private/i);
    });

    it('encrypts managed session sends with unwrapped sessionKey and spawns + auto-manages sessions', async () => {
        const { service, sentMessages, upsertedWatches } = buildFixture('normal');

        const sendRes = await service.controlSession({
            sessionId: 'sess-public',
            action: 'send',
            message: 'Please run yarn typecheck next',
        });
        expect(sendRes.ok).toBe(true);
        expect(sentMessages).toHaveLength(1);
        const decrypted = decryptWithDataKey(
            decodeBase64(sentMessages[0].content),
            publicSessionKey,
        ) as any;
        expect(decrypted.role).toBe('user');
        expect(decrypted.content.text).toBe('Please run yarn typecheck next');
        expect(decrypted.meta.botId).toBe('bot-1');

        const created = await service.createSession({
            machineId: 'linux-box',
            directory: '/workspace/app',
            useWorktree: true,
        });
        expect(created.sessionId).toBe('sess-spawned');
        expect(created.managed).toBe(true);
        expect(upsertedWatches).toHaveLength(1);
        expect(upsertedWatches[0]).toMatchObject({ botId: 'bot-1', sessionId: 'sess-spawned', mode: 'manage' });
    });

    it('seals/opens BotItems and sends markdown-stripped push preview on askUser', async () => {
        const { service, createdEvents } = buildFixture('normal');

        const item = await service.manageItem({
            action: 'create',
            title: 'Deploy v2.4',
            description: 'Waiting for release sign-off',
            doneMeans: 'Merged and tagged',
        });
        if (!item.id) throw new Error('Expected created item');
        expect(item.seq).toBe(1);

        const listed = await service.manageItem({ action: 'list' });
        if (!listed.items) throw new Error('Expected listed items');
        expect(listed.items).toHaveLength(1);
        expect(listed.items[0].body?.title).toBe('Deploy v2.4');

        const askRes = await service.askUser({
            itemId: item.id,
            summary: '**Ready** to deploy `v2.4` to production?',
            questions: [
                {
                    id: 'q1',
                    question: 'Proceed with production deploy?',
                    multiSelect: false,
                    allowCustom: true,
                    options: [
                        { id: 'yes', label: 'Deploy now', recommended: true },
                        { id: 'later', label: 'Wait until tomorrow' },
                    ],
                },
            ],
        });
        expect(askRes.ok).toBe(true);
        expect(askRes.status).toBe('needs_you');
        expect(createdEvents[0].pushPreview.body).toBe('Ready to deploy v2.4 to production?');
    });

    it('hard-enforces read-only mode during look_around patrols', async () => {
        const { service } = buildFixture('look_around');

        // Read operations succeed
        expect((await service.listSessions()).totalVisible).toBe(1);
        expect((await service.manageItem({ action: 'list' })).items).toEqual([]);
        expect((await service.manageMemory({ action: 'read' })).ok).toBe(true);

        // Write operations are hard-rejected
        await expect(
            service.controlSession({ sessionId: 'sess-public', action: 'send', message: 'hi' }),
        ).rejects.toThrow(/forbidden in runMode="look_around"/);
        await expect(
            service.createSession({ machineId: 'linux-box', directory: '/tmp' }),
        ).rejects.toThrow(/forbidden in runMode="look_around"/);
        await expect(
            service.manageItem({ action: 'create', title: 'Should fail' }),
        ).rejects.toThrow(/forbidden in runMode="look_around"/);
        await expect(
            service.manageMemory({ action: 'append', content: '- Note' }),
        ).rejects.toThrow(/forbidden in runMode="look_around"/);
    });

    it('enforces secret blocking, readd guard, 1-click undo, and cross-machine cloud sync in BotWorkspaceSync', async () => {
        const { workspaceSync, kv } = buildFixture('normal');

        // 1. Secret interception
        const secretBlocked = await workspaceSync.append({
            content: 'API key is sk-proj-1234567890abcdefghijklmnop',
        });
        expect(secretBlocked.ok).toBe(false);
        if (!secretBlocked.ok) {
            expect(secretBlocked.code).toBe('SUSPECTED_SECRET_BLOCKED');
        }

        // 2. Normal append syncs to cloud KV and can be pulled onto another host machine
        const ok1 = await workspaceSync.append({ content: '- Prefer yarn typecheck after edits' });
        expect(ok1.ok).toBe(true);

        const machineBWorkspace = new BotWorkspaceSync({
            botId: 'bot-1',
            botSlug: 'scout',
            loadBotDomainKey: async () => domainKey,
            kvTransport: kv,
            baseDir: join(tempDir, 'machine-b'),
        });
        const pulledOnB = await machineBWorkspace.pullFromCloud();
        expect(pulledOnB.memory).toContain('Prefer yarn typecheck after edits');

        // 3. Forget activates readd guard
        const forgotten = await workspaceSync.forget('yarn typecheck');
        expect(forgotten.ok).toBe(true);

        const readdAttempt = await workspaceSync.append({
            content: '- Prefer yarn typecheck after edits',
        });
        expect(readdAttempt.ok).toBe(false);
        if (!readdAttempt.ok) {
            expect(readdAttempt.code).toBe('READD_GUARD_BLOCKED');
        }

        // 4. Undo restores previous MEMORY.md snapshot
        const undone = await workspaceSync.undoMemory();
        expect(undone.ok).toBe(true);
        if (undone.ok) {
            expect(undone.content).toContain('Prefer yarn typecheck after edits');
        }
    });

    it('formats wakeup prompts and bot preambles concisely with NO_REPLY instructions', () => {
        const prompt = formatBotWakeupPrompt({
            type: 'bot-wakeup',
            botId: 'bot-1',
            hostMachineId: 'linux-box',
            homeSessionId: 'home-1',
            reason: 'lifecycle',
            digests: [
                {
                    sessionId: 'sess-public',
                    event: 'turn_complete',
                    at: 1000,
                    seq: 5,
                    mode: 'manage',
                    manageState: 'active',
                    coalescedCount: 2,
                },
            ],
        });
        expect(prompt).toContain('session=sess-public event=turn_complete x2');
        expect(prompt).toContain('NO_REPLY');

        const preamble = buildBotPreamble({
            botSlug: 'scout',
            runMode: 'look_around',
            soul: 'Be concise and proactive.',
            memory: '- Always run tests.',
        });
        expect(preamble).toContain('LOOK_AROUND (READ-ONLY)');
        expect(preamble).toContain('<quoted_session_data>');
        expect(preamble).toContain('NO_REPLY');
    });
});
