import { describe, expect, it } from 'vitest';

import type { FeedItem } from '@/sync/feedTypes';
import { normalizeRawMessage, type NormalizedMessage } from '@/sync/typesRaw';
import type { Session } from '@/sync/storageTypes';
import {
    agentMessagePreview,
    countDesktopAttentionNotices,
    countDesktopAttentionSessions,
    hasPendingDesktopPermissionRequest,
    isReadyEvent,
    isSilentReadyEvent,
    notificationId,
    otherUserMessagePreview,
    sessionNeedsDesktopAttention,
    sessionIdFromPath,
} from './desktopNotificationUtils';

function message(value: Partial<NormalizedMessage>): NormalizedMessage {
    return {
        id: 'message-1',
        localId: null,
        createdAt: 1,
        isSidechain: false,
        role: 'agent',
        content: [],
        ...value,
    } as NormalizedMessage;
}

function session(value: Partial<Session> & Pick<Session, 'id'>): Session {
    return {
        active: true,
        agentState: null,
        metadata: null,
        ...value,
    } as Session;
}

describe('DesktopBridge helpers', () => {
    it('extracts real session IDs from routes', () => {
        expect(sessionIdFromPath('/session/abc%20123')).toBe('abc 123');
        expect(sessionIdFromPath('/session/recent')).toBeNull();
        expect(sessionIdFromPath('/settings')).toBeNull();
    });

    it('separates agent completion content from immediately notifiable user messages', () => {
        expect(agentMessagePreview(message({
            role: 'agent',
            content: [{ type: 'text', text: 'Done', uuid: 'u', parentUUID: null }],
        }))).toBe('Done');
        expect(otherUserMessagePreview(message({
            role: 'user',
            sentBy: 'me',
            content: { type: 'text', text: 'my message' },
        }), 'me')).toBeNull();
        expect(otherUserMessagePreview(message({
            role: 'user',
            sentBy: 'friend',
            content: { type: 'text', text: 'hello' },
        }), 'me')).toBe('hello');
        expect(isReadyEvent(message({
            role: 'event',
            content: { type: 'ready' },
        }))).toBe(true);
        expect(isSilentReadyEvent(message({
            role: 'event',
            content: { type: 'ready' },
        }))).toBe(false);
        expect(isSilentReadyEvent(message({
            role: 'event',
            content: { type: 'ready', silent: true },
        }))).toBe(true);

        const normalizedSilentReady = normalizeRawMessage('m-silent', null, 100, {
            role: 'agent',
            content: {
                type: 'event',
                id: 'evt-silent',
                data: { type: 'ready', silent: true },
            },
        });
        expect(normalizedSilentReady).not.toBeNull();
        expect(isReadyEvent(normalizedSilentReady!)).toBe(true);
        expect(isSilentReadyEvent(normalizedSilentReady!)).toBe(true);
    });

    it('removes all line breaks from notification bodies', () => {
        expect(agentMessagePreview(message({
            role: 'agent',
            content: [
                { type: 'text', text: 'First line\r\n\n   \r\nSecond line', uuid: 'u1', parentUUID: null },
                { type: 'text', text: 'Third\u2028line', uuid: 'u2', parentUUID: null },
            ],
        }))).toBe('First line Second line Third line');
        expect(otherUserMessagePreview(message({
            role: 'user',
            sentBy: 'friend',
            content: { type: 'text', text: 'Hello\n\n\nworld' },
        }), 'me')).toBe('Hello world');
    });

    it('uses plain-text previews for Markdown messages', () => {
        expect(agentMessagePreview(message({
            role: 'agent',
            content: [{
                type: 'text',
                text: '## **Done**\n```ts\nconst hidden = true;\n```\n[Open details](https://example.com)',
                uuid: 'u',
                parentUUID: null,
            }],
        }))).toBe('Done [Code] Open details');
    });

    it('creates stable positive 32-bit notification IDs', () => {
        expect(notificationId('session-a')).toBe(notificationId('session-a'));
        expect(notificationId('session-a')).toBeGreaterThan(0);
        expect(notificationId('session-a')).toBeLessThanOrEqual(0x7fffffff);
    });

    it('uses the same completion dismissal semantics for desktop attention', () => {
        const completed = session({
            id: 'completed',
            agentState: { taskCompleted: 200 } as Session['agentState'],
            metadata: { completionDismissedAt: 100 } as Session['metadata'],
        });

        expect(sessionNeedsDesktopAttention(completed, 150, 300)).toBe(true);
        expect(sessionNeedsDesktopAttention(completed, 200, 300)).toBe(false);
        expect(sessionNeedsDesktopAttention({
            ...completed,
            metadata: { completionDismissedAt: 200 } as Session['metadata'],
        }, 0, 300)).toBe(false);
    });

    it('counts pending permissions and completion once per session', () => {
        const needsPermission = session({
            id: 'attention',
            agentState: {
                taskCompleted: 200,
                requests: {
                    request1: { tool: 'Bash', arguments: {}, createdAt: 250 },
                },
            } as Session['agentState'],
        });

        expect(countDesktopAttentionSessions(
            { attention: needsPermission },
            { attention: needsPermission },
            new Map(),
            300,
        )).toBe(1);
    });

    it('does not persist an attention indicator for ordinary sessions', () => {
        expect(countDesktopAttentionSessions(
            { idle: session({ id: 'idle' }) },
            {},
            new Map(),
            300,
        )).toBe(0);
    });

    it('ignores stale permission requests on archived or offline sessions', () => {
        const staleRequests = {
            request1: { tool: 'Bash', arguments: {}, createdAt: 250 },
        };
        const archived = session({
            id: 'archived-with-request',
            active: false,
            presence: 280,
            metadata: { lifecycleState: 'archived' } as Session['metadata'],
            agentState: { requests: staleRequests } as Session['agentState'],
        });
        const disconnected = session({
            id: 'disconnected-with-request',
            active: false,
            presence: 280,
            agentState: { requests: staleRequests } as Session['agentState'],
        });
        const offlinePresence = session({
            id: 'offline-presence-with-request',
            active: true,
            presence: 280,
            agentState: { requests: staleRequests } as Session['agentState'],
        });
        const archivedButActiveFlag = session({
            id: 'archived-active-flag',
            active: true,
            presence: 'online',
            subsessionStatus: 'archived',
            agentState: {
                taskCompleted: 260,
                requests: staleRequests,
            } as Session['agentState'],
        });
        const liveOnline = session({
            id: 'live-online',
            active: true,
            presence: 'online',
            agentState: { requests: staleRequests } as Session['agentState'],
        });

        expect(hasPendingDesktopPermissionRequest(archived)).toBe(false);
        expect(hasPendingDesktopPermissionRequest(disconnected)).toBe(false);
        expect(hasPendingDesktopPermissionRequest(offlinePresence)).toBe(false);
        expect(hasPendingDesktopPermissionRequest(archivedButActiveFlag)).toBe(false);
        expect(hasPendingDesktopPermissionRequest(liveOnline)).toBe(true);

        expect(countDesktopAttentionSessions(
            {
                archived,
                disconnected,
                offlinePresence,
                archivedButActiveFlag,
            },
            {},
            new Map(),
            300,
        )).toBe(0);

        expect(countDesktopAttentionSessions(
            {
                archived,
                liveOnline,
            },
            {},
            new Map(),
            300,
        )).toBe(1);
    });

    it('excludes muted sessions and default-muted subsessions from desktop attention count', () => {
        const requests = {
            request1: { tool: 'Bash', arguments: {}, createdAt: 250 },
        };
        const mutedRoot = session({
            id: 'muted-root',
            active: true,
            presence: 'online',
            metadata: { notificationsMuted: true } as Session['metadata'],
            agentState: { taskCompleted: 260, requests } as Session['agentState'],
        });
        const defaultSubsession = session({
            id: 'default-sub',
            active: true,
            presence: 'online',
            parentSessionId: 'root-1',
            metadata: { subsession: { parentSessionId: 'root-1', depth: 1, autoCallback: true } } as Session['metadata'],
            agentState: { taskCompleted: 260, requests } as Session['agentState'],
        });
        const unmutedSubsession = session({
            id: 'unmuted-sub',
            active: true,
            presence: 'online',
            parentSessionId: 'root-1',
            metadata: {
                notificationsMuted: false,
                subsession: { parentSessionId: 'root-1', depth: 1, autoCallback: true },
            } as Session['metadata'],
            agentState: { taskCompleted: 260, requests } as Session['agentState'],
        });

        expect(sessionNeedsDesktopAttention(mutedRoot, 0, 300)).toBe(false);
        expect(sessionNeedsDesktopAttention(defaultSubsession, 0, 300)).toBe(false);
        expect(sessionNeedsDesktopAttention(unmutedSubsession, 0, 300)).toBe(true);

        expect(countDesktopAttentionSessions(
            {
                mutedRoot,
                defaultSubsession,
                unmutedSubsession,
            },
            {},
            new Map(),
            300,
        )).toBe(1);
    });

    it('counts only unread notice items for desktop attention badge', () => {
        const feedItems: FeedItem[] = [
            {
                id: 'n1',
                repeatKey: null,
                body: { kind: 'notice', title: 'Alert', text: 'Failed' },
                badge: true,
                meta: null,
                createdAt: 100,
                cursor: '0-1',
                counter: 1,
            },
            {
                id: 'n2',
                repeatKey: null,
                body: { kind: 'notice', title: 'Read', text: 'Old' },
                badge: false,
                meta: null,
                createdAt: 100,
                cursor: '0-2',
                counter: 2,
            },
            {
                id: 'n3',
                repeatKey: null,
                body: { kind: 'text', text: 'Info' },
                badge: true,
                meta: null,
                createdAt: 100,
                cursor: '0-3',
                counter: 3,
            },
        ];
        expect(countDesktopAttentionNotices(feedItems)).toBe(1);
    });

});
