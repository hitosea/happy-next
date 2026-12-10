import { describe, expect, it } from 'vitest';
import type { Message } from '@/sync/typesMessage';
import {
    buildBotActivityCollapse,
    isQuietNoReplyText,
    parseBotDelegatedSender,
    parseBotMemoryPatch,
    parseBotSystemPromptText,
    stripTrailingNoReply,
} from './botMessagePresentation';

function userMsg(id: string, text: string, createdAt = 1000, extra: Partial<Extract<Message, { kind: 'user-text' }>> = {}): Message {
    return {
        kind: 'user-text',
        id,
        localId: null,
        createdAt,
        text,
        ...extra,
    };
}

function agentMsg(id: string, text: string, createdAt = 1001): Message {
    return {
        kind: 'agent-text',
        id,
        localId: null,
        createdAt,
        text,
    };
}

describe('botMessagePresentation', () => {
    it('detects standalone NO_REPLY markers and strips trailing NO_REPLY', () => {
        expect(isQuietNoReplyText('NO_REPLY')).toBe(true);
        expect(isQuietNoReplyText('\n  **NO_REPLY.** \n')).toBe(true);
        expect(isQuietNoReplyText('NO_REPLY\nNO_REPLY')).toBe(true);
        expect(isQuietNoReplyText('Checking now.\n\nNO_REPLY')).toBe(false);
        expect(stripTrailingNoReply('Checking now.\n\nNO_REPLY')).toBe('Checking now.');
        expect(stripTrailingNoReply('Normal reply')).toBe('Normal reply');
    });

    it('parses [BOT WAKEUP] soft_takeover, lifecycle, and item_event payloads', () => {
        const soft = parseBotSystemPromptText([
            '[BOT WAKEUP · reason=soft_takeover]',
            'Session lifecycle digests (inspect via session_read if needed):',
            '- session=cmxh0i78600mnn256vpcxorjz event=turn_complete mode=manage manageState=paused_by_human seq=0 — Owner intervened directly in this session; automatic bot replies paused (soft takeover).',
            'If no action or message to the user is needed, respond with exactly NO_REPLY.',
        ].join('\n'));
        expect(soft?.kind).toBe('wakeup');
        if (soft?.kind === 'wakeup') {
            expect(soft.reason).toBe('soft_takeover');
            expect(soft.digests).toHaveLength(1);
            expect(soft.digests[0].sessionId).toBe('cmxh0i78600mnn256vpcxorjz');
            expect(soft.digests[0].manageState).toBe('paused_by_human');
        }

        const itemEv = parseBotSystemPromptText([
            '[BOT WAKEUP · reason=item_event]',
            'Item events requiring your attention (check via bot_item):',
            '- item=item-1 event=ev-9 kind=answer',
            'If no action or message to the user is needed, respond with exactly NO_REPLY.',
        ].join('\n'));
        expect(itemEv?.kind).toBe('wakeup');
        if (itemEv?.kind === 'wakeup') {
            expect(itemEv.reason).toBe('item_event');
            expect(itemEv.itemEvents).toEqual([{ itemId: 'item-1', eventId: 'ev-9', kind: 'answer' }]);
        }
    });

    it('parses Look around, Tidy-up prompts, memory_patch JSON, and delegated Bot sender', () => {
        const look = parseBotSystemPromptText('Run a read-only Look around patrol for @happy-bot.\n1. Call session_list');
        expect(look).toMatchObject({ kind: 'look_around', botSlug: 'happy-bot' });

        const tidy = parseBotSystemPromptText('Run a zero-tool Tidy-up memory organization pass for @happy-bot.\nReview MEMORY.md');
        expect(tidy).toMatchObject({ kind: 'tidy_up', botSlug: 'happy-bot' });

        const patch = parseBotMemoryPatch('Done.\n<memory_patch>{"summary":"清理旧测试","remove":["- old"],"add":["- new"]}</memory_patch>\nNO_REPLY');
        expect(patch).toEqual({
            summary: '清理旧测试',
            remove: ['- old'],
            add: ['- new'],
            beforeText: 'Done.',
            afterText: '',
        });

        expect(parseBotDelegatedSender({ sentBy: null, sentByName: 'bot:happy-bot' })).toEqual({ botSlug: 'happy-bot' });
        expect(parseBotDelegatedSender({ sentBy: 'user-1', sentByName: 'kuaifan' })).toBeNull();
    });

    it('collapses consecutive quiet wakeup turns while keeping active replied turns uncollapsed', () => {
        const w1 = '[BOT WAKEUP · reason=soft_takeover]\n- session=s1 event=turn_complete mode=manage manageState=paused_by_human seq=1';
        const w2 = '[BOT WAKEUP · reason=lifecycle]\n- session=s2 event=turn_complete mode=observe manageState=active seq=2';
        const w3 = '[BOT WAKEUP · reason=item_event]\n- item=i1 event=e1 kind=answer';

        // Newest-first order
        const allMessages: Message[] = [
            agentMsg('a3', '收到你的拍板决定！', 3001),
            userMsg('u3', w3, 3000),
            agentMsg('a2', 'NO_REPLY', 2001),
            userMsg('u2', w2, 2000),
            agentMsg('a1', 'NO_REPLY', 1001),
            userMsg('u1', w1, 1000),
        ];
        // NO_REPLY messages have been filtered out of visibleMessages
        const visibleMessages = allMessages.filter((m) => !(m.kind === 'agent-text' && isQuietNoReplyText(m.text)));

        const res = buildBotActivityCollapse(allMessages, visibleMessages);
        // u1 & u2 are consecutive quiet turns -> folded onto newest anchor u2, hiding u1
        expect(res.hiddenIds.has('u1')).toBe(true);
        expect(res.hiddenIds.has('u2')).toBe(false);
        const fold = res.foldByAnchorId.get('u2');
        expect(fold?.items.map((x) => x.messageId)).toEqual(['u1', 'u2']);
        // u3 has a substantive reply a3 -> remains an individual non-quiet event row
        expect(res.singleById.get('u3')?.quiet).toBe(false);
    });
});
