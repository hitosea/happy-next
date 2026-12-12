import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiSessionClient } from '@/api/apiSession';
import { startHappyServer } from '@/claude/utils/startHappyServer';
import { invokeSessionBridgeAction } from './bridgeClient';
import { parsePlatformArgs } from './cliIO';
import {
    HAPPY_SESSION_BRIDGE_TOKEN_ENV,
    HAPPY_SESSION_BRIDGE_URL_ENV,
    HAPPY_SESSION_ID_ENV,
} from './sessionBridge';
import {
    computeNextPeerCallChain,
    DEFAULT_MAX_PEER_CALL_DEPTH,
    extractReadablePeerMessage,
    formatIncomingPeerMessage,
    formatQuotedSessionData,
    isSessionPeerPrivate,
    openPeerPayload,
    readPeerDirectoryCache,
    resolveMaxPeerCallDepth,
    sealPeerPayload,
    updatePeerDirectoryCache,
} from './sessionPeer';

describe('sessionPeer protocol & safety guardrails', () => {
    const accountKey = new Uint8Array(randomBytes(32));
    const wrongKey = new Uint8Array(randomBytes(32));

    it('seals and opens peer envelopes with account key, enforcing purpose, target, and expiry', () => {
        const now = 1_700_000_000_000;
        const sealed = sealPeerPayload({
            v: 1,
            purpose: 'session-peer-send',
            fromSessionId: 'sess-a',
            targetSessionId: 'sess-b',
            message: 'check build logs',
            issuedAt: now,
        }, accountKey);

        const opened = openPeerPayload<{ message: string }>(sealed, accountKey, {
            purpose: 'session-peer-send',
            targetSessionId: 'sess-b',
            now: now + 5_000,
        });
        expect(opened.message).toBe('check build logs');

        // Wrong account key fails
        expect(() => openPeerPayload(sealed, wrongKey, {
            purpose: 'session-peer-send',
            targetSessionId: 'sess-b',
            now,
        })).toThrow(/Failed to decrypt/);

        // Wrong targetSessionId fails
        expect(() => openPeerPayload(sealed, accountKey, {
            purpose: 'session-peer-send',
            targetSessionId: 'sess-c',
            now,
        })).toThrow(/targetSessionId mismatch/);

        // Wrong purpose fails
        expect(() => openPeerPayload(sealed, accountKey, {
            purpose: 'session-peer-read',
            targetSessionId: 'sess-b',
            now,
        })).toThrow(/Unexpected session-peer payload purpose/);

        // Expired envelope fails
        expect(() => openPeerPayload(sealed, accountKey, {
            purpose: 'session-peer-send',
            targetSessionId: 'sess-b',
            now: now + 10 * 60_000,
        })).toThrow(/expired/);
    });

    it('enforces self-call refusal and autonomous call-chain hop limit circuit breaker', () => {
        expect(DEFAULT_MAX_PEER_CALL_DEPTH).toBe(5);

        // Self-call refused immediately
        const selfRes = computeNextPeerCallChain(null, 'sess-a', 'sess-a', 5);
        expect(selfRes.ok).toBe(false);
        if (!selfRes.ok) {
            expect(selfRes.code).toBe('self_call_not_allowed');
        }

        // Simulate autonomous hops: A -> B -> C -> A -> B -> C (limit 5)
        let chain = null;
        for (let hop = 1; hop <= 5; hop++) {
            const from = hop % 2 === 1 ? 'sess-a' : 'sess-b';
            const to = hop % 2 === 1 ? 'sess-b' : 'sess-a';
            const step = computeNextPeerCallChain(chain, from, to, 5);
            expect(step.ok).toBe(true);
            if (step.ok) {
                expect(step.next.depth).toBe(hop);
                chain = step.next;
            }
        }

        // Hop 6 trips circuit breaker
        const blocked = computeNextPeerCallChain(chain, 'sess-b', 'sess-a', 5);
        expect(blocked.ok).toBe(false);
        if (!blocked.ok) {
            expect(blocked.code).toBe('peer_call_limit_reached');
            expect(blocked.depth).toBe(5);
            expect(blocked.maxDepth).toBe(5);
        }

        // Clamps env override to [1, 10]
        expect(resolveMaxPeerCallDepth({ HAPPY_SESSION_PEER_MAX_HOPS: '3' })).toBe(3);
        expect(resolveMaxPeerCallDepth({ HAPPY_SESSION_PEER_MAX_HOPS: '0' })).toBe(1);
        expect(resolveMaxPeerCallDepth({ HAPPY_SESSION_PEER_MAX_HOPS: '99' })).toBe(10);
    });

    it('respects privacy boundary from metadata and environment', () => {
        expect(isSessionPeerPrivate(null, {})).toBe(false);
        expect(isSessionPeerPrivate({ peerAccess: 'private' }, {})).toBe(true);
        expect(isSessionPeerPrivate({ peerAccess: 'default' }, { HAPPY_SESSION_PEER_PRIVATE: '1' })).toBe(false);
        expect(isSessionPeerPrivate({}, { HAPPY_SESSION_PEER_PRIVATE: '1' })).toBe(true);
    });

    it('extracts readable user/assistant messages and wraps them in <quoted_session_data> fences', () => {
        const userMsg = extractReadablePeerMessage(
            { role: 'user', content: { type: 'text', text: 'Check API latency' } },
            { seq: 1, createdAt: 1000 },
        );
        const claudeMsg = extractReadablePeerMessage(
            {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: 'P95 is 42ms.' }] } },
                },
            },
            { seq: 2, createdAt: 2000 },
        );
        const acpMsg = extractReadablePeerMessage(
            { role: 'agent', content: { type: 'acp', data: { type: 'message', message: 'Confirmed.' } } },
            { seq: 3, createdAt: 3000 },
        );

        expect(userMsg).toMatchObject({ role: 'user', text: 'Check API latency' });
        expect(claudeMsg).toMatchObject({ role: 'assistant', text: 'P95 is 42ms.' });
        expect(acpMsg).toMatchObject({ role: 'assistant', text: 'Confirmed.' });

        const fenced = formatQuotedSessionData('sess-target', [userMsg!, claudeMsg!]);
        expect(fenced).toContain('<quoted_session_data session_id="sess-target" untrusted="true">');
        expect(fenced).toContain('[#1 user] Check API latency');
        expect(fenced).toContain('[#2 assistant] P95 is 42ms.');
        expect(fenced).toContain('</quoted_session_data>');

        const incoming = formatIncomingPeerMessage({
            fromSessionId: 'sess-a',
            fromTitle: 'Backend Debug',
            message: 'Can you share the schema diff?',
            depth: 2,
            maxDepth: 5,
        });
        expect(incoming).toContain('Backend Debug (sess-a)');
        expect(incoming).toContain('auto-hop 2/5');
        expect(incoming).toContain('<quoted_session_data from_session_id="sess-a" untrusted="true">');
    });
});

describe('session bridge cross-session actions (session.*)', () => {
    const servers: Array<Awaited<ReturnType<typeof startHappyServer>>> = [];

    afterEach(async () => {
        while (servers.length > 0) {
            await servers.pop()!.stop();
        }
    });

    it('surfaces structured session_busy, session_private, and peer_call_limit_reached refusals over the bridge', async () => {
        let peerPrivate = false;
        const fakeClient = {
            sessionId: 'sess-caller',
            getMetadataSnapshot: () => ({ machineId: 'm1', path: '/repo', flavor: 'claude' }),
            isPeerPrivate: () => peerPrivate,
            setPeerPrivacy: async (next: boolean) => {
                await Promise.resolve();
                peerPrivate = next;
                return peerPrivate;
            },
            getPeerCallChain: () => null,
            peerListSessions: vi.fn(async () => ({ currentSessionId: 'sess-caller', sessions: [] })),
            peerReadSession: vi.fn(async () => ({
                sessionId: 'sess-b',
                title: 'Worker B',
                hasMore: false,
                messageCount: 1,
                quotedData: '<quoted_session_data session_id="sess-b" untrusted="true">\n[#1 assistant] ok\n</quoted_session_data>',
                messages: [{ seq: 1, createdAt: 1, role: 'assistant', text: 'ok' }],
            })),
            peerSendToSession: vi.fn(async () => ({
                ok: true,
                accepted: true,
                sessionId: 'sess-b',
                chainId: 'chain-1',
                depth: 1,
                maxDepth: 5,
            })),
            peerCreateSession: vi.fn(async (args: any) => ({
                sessionId: 'sess-new',
                machineId: args.machineId ?? 'm1',
                directory: args.directory ?? '/repo',
                ...(args.useWorktree ? { worktreeBasePath: '/repo', worktreeBranchName: 'session-test' } : {}),
            })),
        } as unknown as ApiSessionClient;

        const server = await startHappyServer(fakeClient, { publishCliBridge: false });
        servers.push(server);
        const env = {
            [HAPPY_SESSION_ID_ENV]: 'sess-caller',
            [HAPPY_SESSION_BRIDGE_URL_ENV]: server.bridgeUrl,
            [HAPPY_SESSION_BRIDGE_TOKEN_ENV]: server.bridgeToken,
        };

        // Read works
        const readRes = await invokeSessionBridgeAction<any>('session.read', { sessionId: 'sess-b', limit: 10 }, { env });
        expect(readRes.sessionId).toBe('sess-b');
        expect(readRes.quotedData).toContain('<quoted_session_data');

        // Privacy toggles
        const privRes = await invokeSessionBridgeAction<any>('session.privacy', { private: true }, { env });
        expect(privRes).toEqual({ sessionId: 'sess-caller', peerPrivate: true });

        // Busy refusal preserves explicit `session_busy` code
        const busyErr = Object.assign(new Error('Target session is currently busy (thinking)'), { code: 'session_busy' });
        (fakeClient.peerSendToSession as ReturnType<typeof vi.fn>).mockRejectedValueOnce(busyErr);
        await expect(
            invokeSessionBridgeAction('session.send', { sessionId: 'sess-b', message: 'ping' }, { env }),
        ).rejects.toMatchObject({ code: 'session_busy' });

        // Hop-limit refusal preserves explicit `peer_call_limit_reached` code & details
        const limitErr = Object.assign(new Error('Autonomous limit (5) reached'), {
            code: 'peer_call_limit_reached',
            details: { depth: 5, maxDepth: 5 },
        });
        (fakeClient.peerSendToSession as ReturnType<typeof vi.fn>).mockRejectedValueOnce(limitErr);
        await expect(
            invokeSessionBridgeAction('session.send', { sessionId: 'sess-b', message: 'ping again' }, { env }),
        ).rejects.toMatchObject({
            code: 'peer_call_limit_reached',
            details: { depth: 5, maxDepth: 5 },
        });

        // `session.send` forwards modelMode + permissionMode
        await invokeSessionBridgeAction('session.send', {
            sessionId: 'sess-b',
            message: 'check build',
            modelMode: 'claude-sonnet-5-5:high',
            permissionMode: 'acceptEdits',
        }, { env });
        expect(fakeClient.peerSendToSession).toHaveBeenLastCalledWith({
            sessionId: 'sess-b',
            message: 'check build',
            modelMode: 'claude-sonnet-5-5:high',
            permissionMode: 'acceptEdits',
        });

        // `session.send` rejects invalid permissionMode
        await expect(
            invokeSessionBridgeAction('session.send', {
                sessionId: 'sess-b',
                message: 'check',
                permissionMode: 'not-a-real-mode',
            }, { env }),
        ).rejects.toMatchObject({ code: 'invalid_arguments' });

        // `session.create` accepts all 7 agents (including qodercn), worktree, auto-create dir, prompt, modelMode, permissionMode
        const created = await invokeSessionBridgeAction<any>('session.create', {
            agent: 'qodercn',
            directory: '/repo/new-dir',
            createDirectory: true,
            useWorktree: true,
            title: 'Refactor task',
            prompt: 'Start refactoring',
            modelMode: 'qmodel_latest:high',
            permissionMode: 'yolo',
        }, { env });
        expect(created).toMatchObject({
            sessionId: 'sess-new',
            worktreeBasePath: '/repo',
            worktreeBranchName: 'session-test',
        });
        expect(fakeClient.peerCreateSession).toHaveBeenLastCalledWith({
            agent: 'qodercn',
            directory: '/repo/new-dir',
            createDirectory: true,
            useWorktree: true,
            title: 'Refactor task',
            prompt: 'Start refactoring',
            modelMode: 'qmodel_latest:high',
            permissionMode: 'yolo',
        });
    });

    it('persists sealed peer directory entries and evicts private sessions', () => {
        const key = new Uint8Array(randomBytes(32));
        const wrongKey = new Uint8Array(randomBytes(32));
        const dir = mkdtempSync(join(tmpdir(), 'happy-peer-cache-'));
        try {
            updatePeerDirectoryCache(key, {
                happyHomeDir: dir,
                upsert: [
                    {
                        sessionId: 'sess-1',
                        title: 'Frontend work',
                        flavor: 'claude',
                        machineId: 'm-1',
                        host: 'devbox',
                        path: '/repo/web',
                        updatedAt: 1000,
                    },
                ],
            });

            const loaded = readPeerDirectoryCache(key, dir);
            expect(loaded['sess-1']).toMatchObject({
                title: 'Frontend work',
                flavor: 'claude',
                path: '/repo/web',
            });
            // Wrong key cannot read the sealed cache
            expect(readPeerDirectoryCache(wrongKey, dir)).toEqual({});

            // Marking private removes it from cache
            updatePeerDirectoryCache(key, { happyHomeDir: dir, removeIds: ['sess-1'] });
            expect(readPeerDirectoryCache(key, dir)).toEqual({});
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('parses boolean CLI flags in bare, space-separated, and equals forms', () => {
        const booleanFlags = new Set(['enabled', 'disabled']);
        expect(parsePlatformArgs(['--enabled', 'false', '--title', 't'], { booleanFlags }).flags).toEqual({
            enabled: false,
            title: 't',
        });
        expect(parsePlatformArgs(['--enabled=false'], { booleanFlags }).flags).toEqual({ enabled: false });
        expect(parsePlatformArgs(['--enabled=true'], { booleanFlags }).flags).toEqual({ enabled: true });
        expect(parsePlatformArgs(['--enabled'], { booleanFlags }).flags).toEqual({ enabled: true });
        expect(parsePlatformArgs(['--disabled'], { booleanFlags }).flags).toEqual({ disabled: true });
        expect(() => parsePlatformArgs(['--enabled=maybe'], { booleanFlags })).toThrow(/expects "true" or "false"/);
    });
});
