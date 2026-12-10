import fastify from 'fastify';
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from 'fastify-type-provider-zod';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Fastify } from '../types';

const SEALED_CONFIG = 'e2e1:YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXo=';
const SEALED_KEY = 'e2e1:c2Vzc2lvbi1rZXktZW5jcnlwdGVkLWZvci1ib3Rz';
const SEALED_BODY = 'e2e1:aXRlbS1ib2R5LWVuY3J5cHRlZA==';
const SEALED_PAYLOAD = 'e2e1:aXRlbS1ldmVudC1wYXlsb2Fk';

const { state, dbMock, resetState, dispatchSessionMessageMock, emitUpdateMock, emitEphemeralMock } = vi.hoisted(() => {
    type MachineRow = { id: string; accountId: string; botDomainKey: string | null };
    type SessionRow = { id: string; accountId: string; botDataKey: string | null };
    type BotRow = {
        id: string;
        accountId: string;
        slug: string;
        hostMachineId: string | null;
        defaultAgent: string;
        scopeMode: string;
        status: string;
        sortOrder: number;
        homeSessionId: string | null;
        soulArtifactId: string | null;
        memoryArtifactId: string | null;
        nextItemSeq: number;
        sealedConfig: string;
        configVersion: number;
        createdAt: Date;
        updatedAt: Date;
    };
    type WatchRow = {
        id: string;
        accountId: string;
        botId: string;
        sessionId: string;
        mode: string;
        manageState: string;
        events: unknown;
        autoTurnCount: number;
        maxAutoTurns: number;
        lastEventSeq: number;
        pendingDigest: unknown;
        scopedDataKey: string | null;
        createdAt: Date;
        updatedAt: Date;
    };
    type ItemRow = {
        id: string;
        botId: string;
        accountId: string;
        seq: number;
        status: string;
        linkedSessionId: string | null;
        version: number;
        sealedBody: string;
        createdAt: Date;
        updatedAt: Date;
    };
    type EventRow = {
        id: string;
        itemId: string;
        accountId: string;
        kind: string;
        authorKind: string;
        requestId: string | null;
        mailState: string;
        mailDeliveredAt: Date | null;
        sealedPayload: string;
        createdAt: Date;
    };

    const state = {
        machines: [] as MachineRow[],
        sessions: [] as SessionRow[],
        bots: [] as BotRow[],
        watches: [] as WatchRow[],
        items: [] as ItemRow[],
        events: [] as EventRow[],
        nextId: 1,
    };

    const resetState = () => {
        state.machines = [];
        state.sessions = [];
        state.bots = [];
        state.watches = [];
        state.items = [];
        state.events = [];
        state.nextId = 1;
    };

    const emitUpdateMock = vi.fn(() => ({ total: 1, sessionScoped: 0 }));
    const emitEphemeralMock = vi.fn(() => ({ total: 1, sessionScoped: 0 }));
    const dispatchSessionMessageMock = vi.fn(async (params: any) => {
        const now = new Date();
        return {
            message: {
                id: `msg-${state.nextId++}`,
                seq: 1,
                localId: params.localId,
                sentBy: params.sentBy,
                sentByName: params.sentByName,
                createdAt: now,
                updatedAt: now,
            },
            ownerSessionScopedDeliveries: 1,
        };
    });

    const dbMock: any = {
        machine: {
            findFirst: vi.fn(async ({ where }: any) =>
                state.machines.find((m) => m.id === where.id && m.accountId === where.accountId) ?? null,
            ),
        },
        session: {
            findFirst: vi.fn(async ({ where }: any) =>
                state.sessions.find((s) => s.id === where.id && s.accountId === where.accountId) ?? null,
            ),
            update: vi.fn(async ({ where, data }: any) => {
                const s = state.sessions.find((row) => row.id === where.id);
                if (!s) throw new Error('Session not found');
                if ('botDataKey' in data) s.botDataKey = data.botDataKey;
                return s;
            }),
            updateMany: vi.fn(async ({ where, data }: any) => {
                let count = 0;
                for (const s of state.sessions) {
                    if (s.id === where.id && s.accountId === where.accountId) {
                        if ('botDataKey' in data) s.botDataKey = data.botDataKey;
                        count += 1;
                    }
                }
                return { count };
            }),
        },
        bot: {
            findMany: vi.fn(async ({ where, include }: any) => {
                const rows = state.bots.filter(
                    (b) =>
                        b.accountId === where.accountId &&
                        (!where.status?.not || b.status !== where.status.not),
                );
                return rows.map((b) => ({
                    ...b,
                    ...(include?.watches ? { watches: state.watches.filter((w) => w.botId === b.id) } : {}),
                    ...(include?.items ? { items: state.items.filter((i) => i.botId === b.id) } : {}),
                }));
            }),
            findFirst: vi.fn(async ({ where, include }: any) => {
                const b =
                    state.bots.find((row) => row.id === where.id && row.accountId === where.accountId) ?? null;
                if (!b) return null;
                return {
                    ...b,
                    ...(include?.watches ? { watches: state.watches.filter((w) => w.botId === b.id) } : {}),
                    ...(include?.items ? { items: state.items.filter((i) => i.botId === b.id) } : {}),
                };
            }),
            create: vi.fn(async ({ data }: any) => {
                const now = new Date();
                const row: BotRow = {
                    id: `bot-${state.nextId++}`,
                    accountId: data.accountId,
                    slug: data.slug,
                    hostMachineId: data.hostMachineId ?? null,
                    defaultAgent: data.defaultAgent ?? 'claude',
                    scopeMode: data.scopeMode ?? 'global',
                    status: data.status ?? 'active',
                    sortOrder: data.sortOrder ?? 0,
                    homeSessionId: data.homeSessionId ?? null,
                    soulArtifactId: data.soulArtifactId ?? null,
                    memoryArtifactId: data.memoryArtifactId ?? null,
                    nextItemSeq: 1,
                    sealedConfig: data.sealedConfig,
                    configVersion: 1,
                    createdAt: now,
                    updatedAt: now,
                };
                state.bots.push(row);
                return row;
            }),
            update: vi.fn(async ({ where, data }: any) => {
                const b = state.bots.find((row) => row.id === where.id);
                if (!b) throw new Error('Bot not found');
                for (const [key, value] of Object.entries(data)) {
                    if (key === 'nextItemSeq' && value && typeof value === 'object' && 'increment' in (value as any)) {
                        b.nextItemSeq += (value as any).increment;
                    } else {
                        (b as any)[key] = value;
                    }
                }
                b.updatedAt = new Date();
                return b;
            }),
            delete: vi.fn(async ({ where }: any) => {
                const idx = state.bots.findIndex((b) => b.id === where.id);
                if (idx >= 0) {
                    const [removed] = state.bots.splice(idx, 1);
                    state.watches = state.watches.filter((w) => w.botId !== removed.id);
                    return removed;
                }
                throw new Error('Bot not found');
            }),
        },
        botSessionWatch: {
            findMany: vi.fn(async ({ where }: any) => {
                return state.watches.filter(
                    (w) =>
                        (!where.accountId || w.accountId === where.accountId) &&
                        (!where.botId || w.botId === where.botId) &&
                        (!where.sessionId || w.sessionId === where.sessionId),
                );
            }),
            findFirst: vi.fn(async ({ where, include }: any) => {
                const found =
                    state.watches.find((w) => {
                        if (where.accountId && w.accountId !== where.accountId) return false;
                        if (where.sessionId && w.sessionId !== where.sessionId) return false;
                        if (where.mode && w.mode !== where.mode) return false;
                        if (where.manageState && w.manageState !== where.manageState) return false;
                        if (typeof where.botId === 'string' && w.botId !== where.botId) return false;
                        if (where.botId && typeof where.botId === 'object' && where.botId.not && w.botId === where.botId.not) {
                            return false;
                        }
                        return true;
                    }) ?? null;
                if (!found) return null;
                return {
                    ...found,
                    ...(include?.bot ? { bot: state.bots.find((b) => b.id === found.botId) ?? null } : {}),
                };
            }),
            upsert: vi.fn(async ({ where, create, update }: any) => {
                const key = where.botId_sessionId;
                const existing = state.watches.find(
                    (w) => w.botId === key.botId && w.sessionId === key.sessionId,
                );
                if (existing) {
                    Object.assign(existing, update, { updatedAt: new Date() });
                    return existing;
                }
                const now = new Date();
                const row: WatchRow = {
                    id: `watch-${state.nextId++}`,
                    accountId: create.accountId,
                    botId: create.botId,
                    sessionId: create.sessionId,
                    mode: create.mode,
                    manageState: create.manageState,
                    events: create.events,
                    autoTurnCount: create.autoTurnCount ?? 0,
                    maxAutoTurns: create.maxAutoTurns ?? 6,
                    lastEventSeq: 0,
                    pendingDigest: null,
                    scopedDataKey: create.scopedDataKey ?? null,
                    createdAt: now,
                    updatedAt: now,
                };
                state.watches.push(row);
                return row;
            }),
            update: vi.fn(async ({ where, data }: any) => {
                const w = state.watches.find((row) => row.id === where.id);
                if (!w) throw new Error('Watch not found');
                Object.assign(w, data, { updatedAt: new Date() });
                return w;
            }),
            updateMany: vi.fn(async ({ where, data }: any) => {
                let count = 0;
                for (const w of state.watches) {
                    if (where.id && w.id !== where.id) continue;
                    if (where.mode && w.mode !== where.mode) continue;
                    if (where.manageState && w.manageState !== where.manageState) continue;
                    if (where.autoTurnCount?.lt !== undefined && !(w.autoTurnCount < where.autoTurnCount.lt)) continue;
                    if (data.autoTurnCount?.increment) {
                        w.autoTurnCount += data.autoTurnCount.increment;
                    }
                    w.updatedAt = new Date();
                    count += 1;
                }
                return { count };
            }),
            deleteMany: vi.fn(async ({ where }: any) => {
                const before = state.watches.length;
                state.watches = state.watches.filter((w) => {
                    if (where.accountId && w.accountId !== where.accountId) return true;
                    if (where.botId && w.botId !== where.botId) return true;
                    if (where.sessionId && w.sessionId !== where.sessionId) return true;
                    return false;
                });
                return { count: before - state.watches.length };
            }),
        },
        botItem: {
            findMany: vi.fn(async ({ where, include }: any) => {
                return state.items
                    .filter(
                        (i) =>
                            i.accountId === where.accountId &&
                            i.botId === where.botId &&
                            (!where.status || i.status === where.status),
                    )
                    .map((i) => ({
                        ...i,
                        ...(include?.events ? { events: state.events.filter((e) => e.itemId === i.id) } : {}),
                    }));
            }),
            findFirst: vi.fn(async ({ where }: any) =>
                state.items.find(
                    (i) => i.id === where.id && i.botId === where.botId && i.accountId === where.accountId,
                ) ?? null,
            ),
            create: vi.fn(async ({ data }: any) => {
                const now = new Date();
                const row: ItemRow = {
                    id: `item-${state.nextId++}`,
                    botId: data.botId,
                    accountId: data.accountId,
                    seq: data.seq,
                    status: data.status,
                    linkedSessionId: data.linkedSessionId ?? null,
                    version: 1,
                    sealedBody: data.sealedBody,
                    createdAt: now,
                    updatedAt: now,
                };
                state.items.push(row);
                return row;
            }),
            update: vi.fn(async ({ where, data }: any) => {
                const item = state.items.find((i) => i.id === where.id);
                if (!item) throw new Error('Item not found');
                for (const [k, v] of Object.entries(data)) {
                    if (k === 'version' && v && typeof v === 'object' && 'increment' in (v as any)) {
                        item.version += (v as any).increment;
                    } else {
                        (item as any)[k] = v;
                    }
                }
                item.updatedAt = new Date();
                return item;
            }),
        },
        botItemEvent: {
            findFirst: vi.fn(async ({ where }: any) =>
                state.events.find(
                    (e) => e.itemId === where.itemId && (!where.requestId || e.requestId === where.requestId),
                ) ?? null,
            ),
            findUnique: vi.fn(async ({ where, include }: any) => {
                const e = state.events.find((row) => row.id === where.id) ?? null;
                if (!e) return null;
                const item = state.items.find((i) => i.id === e.itemId) ?? null;
                const bot = item ? state.bots.find((b) => b.id === item.botId) ?? null : null;
                return {
                    ...e,
                    ...(include?.item ? { item: item ? { ...item, bot } : null } : {}),
                };
            }),
            findMany: vi.fn(async ({ where }: any) => {
                return state.events.filter((e) => !where.mailState || e.mailState === where.mailState);
            }),
            create: vi.fn(async ({ data }: any) => {
                const row: EventRow = {
                    id: `evt-${state.nextId++}`,
                    itemId: data.itemId,
                    accountId: data.accountId,
                    kind: data.kind,
                    authorKind: data.authorKind,
                    requestId: data.requestId ?? null,
                    mailState: data.mailState ?? 'none',
                    mailDeliveredAt: null,
                    sealedPayload: data.sealedPayload,
                    createdAt: new Date(),
                };
                state.events.push(row);
                return row;
            }),
            updateMany: vi.fn(async ({ where, data }: any) => {
                let count = 0;
                for (const e of state.events) {
                    if (e.id === where.id && (!where.mailState || e.mailState === where.mailState)) {
                        if (data.mailState) e.mailState = data.mailState;
                        if (data.mailDeliveredAt) e.mailDeliveredAt = data.mailDeliveredAt;
                        count += 1;
                    }
                }
                return { count };
            }),
        },
        accountPushToken: {
            findMany: vi.fn(async () => []),
        },
        $transaction: vi.fn(async (cb: (tx: any) => Promise<any>) => cb(dbMock)),
    };

    return { state, dbMock, resetState, dispatchSessionMessageMock, emitUpdateMock, emitEphemeralMock };
});

vi.mock('@/storage/files', () => ({ getPublicUrl: vi.fn((p: string) => p) }));
vi.mock('@/storage/db', () => ({ db: dbMock }));
vi.mock('@/storage/seq', () => ({ allocateUserSeq: vi.fn(async () => 1) }));
vi.mock('@/app/session/sessionMessageDispatch', () => ({
    dispatchSessionMessage: dispatchSessionMessageMock,
}));
vi.mock('@/app/events/eventRouter', async () => {
    const actual = await vi.importActual<typeof import('@/app/events/eventRouter')>('@/app/events/eventRouter');
    return {
        ...actual,
        eventRouter: {
            emitUpdate: emitUpdateMock,
            emitEphemeral: emitEphemeralMock,
            getConnections: vi.fn(() => new Set()),
        },
    };
});

import { botRoutes } from './botRoutes';
import { __resetBotOutboxForTests, deliverOwedBotItemEvent } from '@/app/bots/itemOutbox';
import { handleHumanMessageSoftTakeover } from '@/app/bots/softTakeover';
import { __resetHumanTypingForTests, markHumanTypingInSession } from '@/app/bots/state';

async function buildApp() {
    const app = fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.decorate('authenticate', async (request: any) => {
        request.userId = 'acc-1';
    });
    const typed = app.withTypeProvider<ZodTypeProvider>() as unknown as Fastify;
    botRoutes(typed);
    await app.ready();
    return app;
}

describe('botRoutes', () => {
    beforeEach(() => {
        resetState();
        __resetHumanTypingForTests();
        __resetBotOutboxForTests({
            isBotOnline: () => false,
            deliverWakeup: () => ({ delivered: false }),
        });
        dispatchSessionMessageMock.mockClear();
        emitUpdateMock.mockClear();
        emitEphemeralMock.mockClear();

        state.machines.push(
            { id: 'mac-mini', accountId: 'acc-1', botDomainKey: 'e2e1:abc' },
            { id: 'linux-box', accountId: 'acc-1', botDomainKey: 'e2e1:def' },
        );
        state.sessions.push(
            { id: 'sess-normal', accountId: 'acc-1', botDataKey: SEALED_KEY },
            { id: 'sess-private', accountId: 'acc-1', botDataKey: null },
            { id: 'sess-home-a', accountId: 'acc-1', botDataKey: SEALED_KEY },
            { id: 'sess-home-b', accountId: 'acc-1', botDataKey: SEALED_KEY },
        );
    });

    afterEach(() => {
        __resetHumanTypingForTests();
        __resetBotOutboxForTests();
    });

    it('creates, lists, migrates host machine, and enforces config version lock on Bots', async () => {
        const app = await buildApp();

        const createRes = await app.inject({
            method: 'POST',
            url: '/v1/bots',
            payload: {
                slug: 'scout',
                hostMachineId: 'mac-mini',
                defaultAgent: 'claude',
                scopeMode: 'global',
                homeSessionId: 'sess-home-a',
                sealedConfig: SEALED_CONFIG,
            },
        });
        expect(createRes.statusCode).toBe(201);
        const bot = createRes.json().bot;
        expect(bot.slug).toBe('scout');
        expect(bot.hostMachineId).toBe('mac-mini');

        // Migrate brain to linux-box
        const migrateRes = await app.inject({
            method: 'PATCH',
            url: `/v1/bots/${bot.id}`,
            payload: {
                hostMachineId: 'linux-box',
                expectedConfigVersion: 1,
                sealedConfig: SEALED_CONFIG,
            },
        });
        expect(migrateRes.statusCode).toBe(200);
        expect(migrateRes.json().bot.hostMachineId).toBe('linux-box');
        expect(migrateRes.json().bot.configVersion).toBe(2);

        // Stale config version rejected
        const staleRes = await app.inject({
            method: 'PATCH',
            url: `/v1/bots/${bot.id}`,
            payload: {
                expectedConfigVersion: 1,
                sealedConfig: SEALED_CONFIG,
            },
        });
        expect(staleRes.statusCode).toBe(409);

        await app.close();
    });

    it('enforces private session isolation, cycle detection, and single-writer manage lease with forceTransfer', async () => {
        const app = await buildApp();

        const botA = (
            await app.inject({
                method: 'POST',
                url: '/v1/bots',
                payload: { slug: 'scout', homeSessionId: 'sess-home-a', sealedConfig: SEALED_CONFIG },
            })
        ).json().bot;
        const botB = (
            await app.inject({
                method: 'POST',
                url: '/v1/bots',
                payload: { slug: 'nova', homeSessionId: 'sess-home-b', sealedConfig: SEALED_CONFIG },
            })
        ).json().bot;

        // Private session rejected
        const privRes = await app.inject({
            method: 'PUT',
            url: `/v1/bots/${botA.id}/watches/sess-private`,
            payload: { mode: 'manage' },
        });
        expect(privRes.statusCode).toBe(409);
        expect(privRes.json().code).toBe('SESSION_PRIVATE');

        // Self-watch rejected
        const selfRes = await app.inject({
            method: 'PUT',
            url: `/v1/bots/${botA.id}/watches/sess-home-a`,
            payload: { mode: 'observe' },
        });
        expect(selfRes.statusCode).toBe(409);
        expect(selfRes.json().code).toBe('SELF_WATCH_FORBIDDEN');

        // Cycle A -> B -> A rejected
        const abRes = await app.inject({
            method: 'PUT',
            url: `/v1/bots/${botA.id}/watches/sess-home-b`,
            payload: { mode: 'observe' },
        });
        expect(abRes.statusCode).toBe(200);

        const baRes = await app.inject({
            method: 'PUT',
            url: `/v1/bots/${botB.id}/watches/sess-home-a`,
            payload: { mode: 'observe' },
        });
        expect(baRes.statusCode).toBe(409);
        expect(baRes.json().code).toBe('WATCH_CYCLE_DETECTED');

        // Single-writer manage conflict + forceTransfer
        const m1 = await app.inject({
            method: 'PUT',
            url: `/v1/bots/${botA.id}/watches/sess-normal`,
            payload: { mode: 'manage' },
        });
        expect(m1.statusCode).toBe(200);

        const conflict = await app.inject({
            method: 'PUT',
            url: `/v1/bots/${botB.id}/watches/sess-normal`,
            payload: { mode: 'manage' },
        });
        expect(conflict.statusCode).toBe(409);
        expect(conflict.json().code).toBe('SESSION_ALREADY_MANAGED');

        const transfer = await app.inject({
            method: 'PUT',
            url: `/v1/bots/${botB.id}/watches/sess-normal`,
            payload: { mode: 'manage', forceTransfer: true },
        });
        expect(transfer.statusCode).toBe(200);
        const oldWatch = state.watches.find((w) => w.botId === botA.id && w.sessionId === 'sess-normal');
        expect(oldWatch?.mode).toBe('observe');

        await app.close();
    });

    it('enforces typing guard, soft takeover, resume lease, and 6-turn circuit breaker on bot send', async () => {
        const app = await buildApp();

        const bot = (
            await app.inject({
                method: 'POST',
                url: '/v1/bots',
                payload: { slug: 'scout', sealedConfig: SEALED_CONFIG },
            })
        ).json().bot;

        await app.inject({
            method: 'PUT',
            url: `/v1/bots/${bot.id}/watches/sess-normal`,
            payload: { mode: 'manage', maxAutoTurns: 2 },
        });

        // Typing guard defers bot send (Orca #62404)
        markHumanTypingInSession('sess-normal');
        const typingRes = await app.inject({
            method: 'POST',
            url: `/v1/bots/${bot.id}/sessions/sess-normal/send`,
            payload: { content: 'enc-msg', localId: 'loc-0' },
        });
        expect(typingRes.statusCode).toBe(409);
        expect(typingRes.json().code).toBe('HUMAN_TYPING');
        __resetHumanTypingForTests();

        // Turn 1 & Turn 2 succeed
        const s1 = await app.inject({
            method: 'POST',
            url: `/v1/bots/${bot.id}/sessions/sess-normal/send`,
            payload: { content: 'enc-1', localId: 'loc-1' },
        });
        expect(s1.statusCode).toBe(200);
        expect(s1.json().autoTurnCount).toBe(1);

        const s2 = await app.inject({
            method: 'POST',
            url: `/v1/bots/${bot.id}/sessions/sess-normal/send`,
            payload: { content: 'enc-2', localId: 'loc-2' },
        });
        expect(s2.statusCode).toBe(200);
        expect(s2.json().autoTurnCount).toBe(2);

        // Turn 3 trips circuit breaker -> 429 & paused_by_human
        const s3 = await app.inject({
            method: 'POST',
            url: `/v1/bots/${bot.id}/sessions/sess-normal/send`,
            payload: { content: 'enc-3', localId: 'loc-3' },
        });
        expect(s3.statusCode).toBe(429);
        expect(s3.json().code).toBe('CIRCUIT_BREAKER_TRIPPED');

        // Owner resumes lease -> resets autoTurnCount to 0
        const resumeRes = await app.inject({
            method: 'POST',
            url: '/v1/sessions/sess-normal/bot-lease/resume',
        });
        expect(resumeRes.statusCode).toBe(200);
        expect(resumeRes.json().watch.manageState).toBe('active');
        expect(resumeRes.json().watch.autoTurnCount).toBe(0);

        // Soft takeover triggered by human message flips back to paused_by_human
        const takeover = await handleHumanMessageSoftTakeover(dbMock, {
            accountId: 'acc-1',
            sessionId: 'sess-normal',
        });
        expect(takeover.tookOver).toBe(true);
        expect(takeover.watch?.manageState).toBe('paused_by_human');

        const blockedAfterTakeover = await app.inject({
            method: 'POST',
            url: `/v1/bots/${bot.id}/sessions/sess-normal/send`,
            payload: { content: 'enc-4', localId: 'loc-4' },
        });
        expect(blockedAfterTakeover.statusCode).toBe(409);
        expect(blockedAfterTakeover.json().code).toBe('LEASE_PAUSED_BY_HUMAN');

        await app.close();
    });

    it('supports transactional Ask/Answer outbox and session privacy toggle removing watches', async () => {
        const app = await buildApp();

        const bot = (
            await app.inject({
                method: 'POST',
                url: '/v1/bots',
                payload: { slug: 'scout', hostMachineId: 'mac-mini', sealedConfig: SEALED_CONFIG },
            })
        ).json().bot;

        // Attach watch, then toggle session private -> removes all watches automatically
        await app.inject({
            method: 'PUT',
            url: `/v1/bots/${bot.id}/watches/sess-normal`,
            payload: { mode: 'manage' },
        });
        const privToggle = await app.inject({
            method: 'PATCH',
            url: '/v1/sessions/sess-normal/bot-key',
            payload: { botDataKey: null },
        });
        expect(privToggle.statusCode).toBe(200);
        expect(privToggle.json().removedWatchCount).toBe(1);
        expect(state.watches).toHaveLength(0);

        // Batch sync restores botDataKey
        const batchRes = await app.inject({
            method: 'POST',
            url: '/v1/sessions/bot-keys/batch',
            payload: { entries: [{ sessionId: 'sess-normal', botDataKey: SEALED_KEY }] },
        });
        expect(batchRes.statusCode).toBe(200);
        expect(batchRes.json().updatedCount).toBe(1);

        // Create item -> Bot asks -> status becomes needs_you
        const item = (
            await app.inject({
                method: 'POST',
                url: `/v1/bots/${bot.id}/items`,
                payload: { sealedBody: SEALED_BODY },
            })
        ).json().item;
        expect(item.seq).toBe(1);

        const askRes = await app.inject({
            method: 'POST',
            url: `/v1/bots/${bot.id}/items/${item.id}/events`,
            payload: {
                kind: 'ask',
                authorKind: 'bot',
                sealedPayload: SEALED_PAYLOAD,
                pushPreview: { body: '**Deploy** to production now?' },
            },
        });
        expect(askRes.statusCode).toBe(201);
        expect(askRes.json().item.status).toBe('needs_you');

        // Owner submits answer while bot is offline -> transitions to working + mailState stays 'owed'
        const ansRes = await app.inject({
            method: 'POST',
            url: `/v1/bots/${bot.id}/items/${item.id}/events`,
            payload: {
                kind: 'answer',
                authorKind: 'owner',
                requestId: 'req-ans-1',
                sealedPayload: SEALED_PAYLOAD,
            },
        });
        expect(ansRes.statusCode).toBe(201);
        expect(ansRes.json().item.status).toBe('working');
        expect(ansRes.json().event.mailState).toBe('owed');

        // Idempotent duplicate answer request
        const dupRes = await app.inject({
            method: 'POST',
            url: `/v1/bots/${bot.id}/items/${item.id}/events`,
            payload: {
                kind: 'answer',
                authorKind: 'owner',
                requestId: 'req-ans-1',
                sealedPayload: SEALED_PAYLOAD,
            },
        });
        expect(dupRes.statusCode).toBe(200);
        expect(dupRes.json().deduplicated).toBe(true);

        // When Bot comes online, outbox delivers & marks mailState = 'sent'
        __resetBotOutboxForTests({
            isBotOnline: () => true,
            deliverWakeup: () => ({ delivered: true }),
        });
        const delivery = await deliverOwedBotItemEvent(ansRes.json().event.id);
        expect(delivery.delivered).toBe(true);
        const evt = state.events.find((e) => e.id === ansRes.json().event.id);
        expect(evt?.mailState).toBe('sent');

        await app.close();
    });
});
