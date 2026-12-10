import { beforeEach, describe, expect, it } from 'vitest';
import {
    findBotByHomeSessionId,
    findPendingAskForBot,
    getPrimaryWatchForSession,
    useBotStore,
    type BotItemRecord,
    type BotRecord,
    type BotWatchRecord,
} from './botStore';

function makeBot(overrides?: Partial<BotRecord>): BotRecord {
    return {
        id: overrides?.id ?? 'bot-1',
        slug: overrides?.slug ?? 'scout',
        hostMachineId: overrides?.hostMachineId ?? 'mac-mini',
        defaultAgent: overrides?.defaultAgent ?? 'claude',
        scopeMode: overrides?.scopeMode ?? 'global',
        status: overrides?.status ?? 'active',
        sortOrder: overrides?.sortOrder ?? 0,
        homeSessionId: overrides?.homeSessionId ?? 'sess-home-1',
        soulArtifactId: null,
        memoryArtifactId: null,
        nextItemSeq: 1,
        sealedConfig: 'e2e1:abc',
        configVersion: 1,
        config: {
            name: overrides?.config?.name ?? 'Scout',
            permissionPolicy: 'default',
        },
        itemCounts: overrides?.itemCounts ?? { needs_you: 0, working: 0, waiting: 0, done: 0 },
        createdAt: 1000,
        updatedAt: 1000,
    };
}

function makeWatch(overrides?: Partial<BotWatchRecord>): BotWatchRecord {
    return {
        id: overrides?.id ?? 'w-1',
        botId: overrides?.botId ?? 'bot-1',
        sessionId: overrides?.sessionId ?? 'sess-1',
        mode: overrides?.mode ?? 'manage',
        manageState: overrides?.manageState ?? 'active',
        events: ['turn_complete', 'waiting_permission', 'error'],
        autoTurnCount: 0,
        maxAutoTurns: 6,
        lastEventSeq: 0,
        pendingDigest: null,
        scopedDataKey: null,
        createdAt: 1000,
        updatedAt: 1000,
    };
}

describe('botStore', () => {
    beforeEach(() => {
        useBotStore.getState().reset();
    });

    it('hydrates bots and indexes watches by session with manage prioritized over observe', () => {
        const botA = makeBot({ id: 'bot-a', slug: 'scout', sortOrder: 1 });
        const botB = makeBot({ id: 'bot-b', slug: 'nova', sortOrder: 0, homeSessionId: 'sess-home-b' });

        useBotStore.getState().applyBotsSnapshot([botA, botB], {
            'bot-a': [makeWatch({ id: 'w-obs', botId: 'bot-a', sessionId: 'sess-x', mode: 'observe' })],
            'bot-b': [makeWatch({ id: 'w-mgr', botId: 'bot-b', sessionId: 'sess-x', mode: 'manage' })],
        });

        const state = useBotStore.getState();
        expect(state.botOrder).toEqual(['bot-b', 'bot-a']);
        const primary = getPrimaryWatchForSession(state.watchesBySessionId, 'sess-x');
        expect(primary?.botId).toBe('bot-b');
        expect(primary?.mode).toBe('manage');
        expect(findBotByHomeSessionId(state.bots, 'sess-home-b')?.id).toBe('bot-b');
    });

    it('detects pending unanswered Ask Card and clears it once owner answer event arrives', () => {
        const bot = makeBot({ id: 'bot-1', homeSessionId: 'sess-home-1' });
        useBotStore.getState().upsertBot(bot);

        const item: BotItemRecord = {
            id: 'item-1',
            botId: 'bot-1',
            seq: 1,
            status: 'needs_you',
            linkedSessionId: 'sess-work',
            version: 2,
            sealedBody: 'e2e1:body',
            body: { title: 'Deploy decision', description: '', links: [] },
            events: [
                {
                    id: 'evt-ask-1',
                    itemId: 'item-1',
                    kind: 'ask',
                    authorKind: 'bot',
                    requestId: null,
                    mailState: 'none',
                    mailDeliveredAt: null,
                    sealedPayload: 'e2e1:ask',
                    payload: {
                        kind: 'ask',
                        ask: {
                            summary: 'Ready to deploy?',
                            questions: [
                                {
                                    id: 'q1',
                                    question: 'Ship now?',
                                    multiSelect: false,
                                    allowCustom: true,
                                    options: [{ id: 'yes', label: 'Yes', recommended: true }],
                                },
                            ],
                        },
                    },
                    createdAt: 2000,
                },
            ],
            createdAt: 1000,
            updatedAt: 2000,
        };

        useBotStore.getState().setBotItems('bot-1', [item]);
        expect(useBotStore.getState().bots['bot-1'].itemCounts.needs_you).toBe(1);

        const pending = findPendingAskForBot(
            useBotStore.getState().bots['bot-1'],
            useBotStore.getState().itemsByBotId['bot-1'],
        );
        expect(pending).not.toBeNull();
        expect(pending?.askEventId).toBe('evt-ask-1');
        expect(pending?.ask.questions[0].question).toBe('Ship now?');

        // Owner submits answer -> transitions item to working and clears pending ask
        useBotStore.getState().appendItemEvent(
            'bot-1',
            'item-1',
            { ...item, status: 'working', version: 3, updatedAt: 3000 },
            {
                id: 'evt-ans-1',
                itemId: 'item-1',
                kind: 'answer',
                authorKind: 'owner',
                requestId: 'req-1',
                mailState: 'owed',
                mailDeliveredAt: null,
                sealedPayload: 'e2e1:ans',
                payload: { kind: 'answer' },
                createdAt: 3000,
            },
        );

        expect(useBotStore.getState().bots['bot-1'].itemCounts.needs_you).toBe(0);
        expect(useBotStore.getState().bots['bot-1'].itemCounts.working).toBe(1);
        expect(
            findPendingAskForBot(
                useBotStore.getState().bots['bot-1'],
                useBotStore.getState().itemsByBotId['bot-1'],
            ),
        ).toBeNull();
    });

    it('manages outer Bot panel open/toggle/close and cleans up state on bot removal', () => {
        const bot = makeBot({ id: 'bot-1' });
        useBotStore.getState().upsertBot(bot);

        useBotStore.getState().openBotPanel('bot-1', 'memory');
        expect(useBotStore.getState().desktopPanelOpen).toBe(true);
        expect(useBotStore.getState().activePanelTab).toBe('memory');

        useBotStore.getState().toggleBotPanel('bot-1');
        expect(useBotStore.getState().desktopPanelOpen).toBe(false);

        useBotStore.getState().openBotPanel('bot-1', 'settings');
        useBotStore.getState().setHighlightedBotId('bot-1');
        useBotStore.getState().removeBot('bot-1');
        expect(useBotStore.getState().desktopPanelOpen).toBe(false);
        expect(useBotStore.getState().activePanelBotId).toBeNull();
        expect(useBotStore.getState().highlightedBotId).toBeNull();
    });
});
