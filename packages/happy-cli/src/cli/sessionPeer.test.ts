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
    applyPeerReadBudget,
    computeNextPeerCallChain,
    DEFAULT_MAX_PEER_CALL_DEPTH,
    DEFAULT_PEER_READ_MAX_CHARS,
    EMULATOR_PEER_CONTROL_RPC,
    extractReadablePeerMessage,
    formatIncomingPeerMessage,
    formatQuotedSessionData,
    isSessionPeerPrivate,
    MAX_PEER_READ_MAX_CHARS,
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

        // Emulator peer control envelope with meta argument
        expect(EMULATOR_PEER_CONTROL_RPC).toBe('emulator-peer-control');
        const sealedEmu = sealPeerPayload(
            { request: { action: 'status', params: {} } },
            accountKey,
            { purpose: 'emulator-peer-control', targetMachineId: 'machine-mac', issuedAt: now },
        );
        const openedEmu = openPeerPayload<{ request: { action: string } }>(sealedEmu, accountKey, {
            purpose: 'emulator-peer-control',
            targetMachineId: 'machine-mac',
            now: now + 1_000,
        });
        expect(openedEmu.request.action).toBe('status');
    });

    it('enforces self-call refusal and autonomous call-chain hop limit circuit breaker', () => {
        expect(DEFAULT_MAX_PEER_CALL_DEPTH).toBe(6);

        // Self-call refused immediately
        const selfRes = computeNextPeerCallChain(null, 'sess-a', 'sess-a', 6);
        expect(selfRes.ok).toBe(false);
        if (!selfRes.ok) {
            expect(selfRes.code).toBe('self_call_not_allowed');
        }

        // Simulate autonomous hops: 3 full round-trips (limit 6)
        let chain = null;
        for (let hop = 1; hop <= 6; hop++) {
            const from = hop % 2 === 1 ? 'sess-a' : 'sess-b';
            const to = hop % 2 === 1 ? 'sess-b' : 'sess-a';
            const step = computeNextPeerCallChain(chain, from, to, 6);
            expect(step.ok).toBe(true);
            if (step.ok) {
                expect(step.next.depth).toBe(hop);
                chain = step.next;
            }
        }

        // Hop 7 trips circuit breaker
        const blocked = computeNextPeerCallChain(chain, 'sess-a', 'sess-b', 6);
        expect(blocked.ok).toBe(false);
        if (!blocked.ok) {
            expect(blocked.code).toBe('peer_call_limit_reached');
            expect(blocked.depth).toBe(6);
            expect(blocked.maxDepth).toBe(6);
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

    it('applies two-level newest-first read budget, supports lossless charOffset continuation, and emits actionable hints', () => {
        expect(DEFAULT_PEER_READ_MAX_CHARS).toBe(32_000);
        expect(MAX_PEER_READ_MAX_CHARS).toBe(200_000);

        // Multi-message newest-first priority: latest message stays intact, older history shares remaining budget
        const m1 = { seq: 1, createdAt: 100, role: 'user' as const, text: 'A'.repeat(1_000) };
        const m2 = { seq: 2, createdAt: 200, role: 'assistant' as const, text: 'B'.repeat(1_500) };
        const m3 = { seq: 3, createdAt: 300, role: 'assistant' as const, text: 'C'.repeat(2_000) };

        const newestBudgeted = applyPeerReadBudget([m1, m2, m3], { maxTotalChars: 2_600, priority: 'newest' });
        expect(newestBudgeted.omittedByBudget).toBe(true);
        expect(newestBudgeted.oldestSeq).toBe(2);
        expect(newestBudgeted.newestSeq).toBe(3);
        expect(newestBudgeted.totalReturnedChars).toBe(2_600);
        expect(newestBudgeted.messages).toHaveLength(2);
        expect(newestBudgeted.messages[0]).toEqual({
            seq: 2,
            createdAt: 200,
            role: 'assistant',
            text: 'B'.repeat(600),
            totalChars: 1_500,
            charOffset: 0,
            truncated: true,
            nextCharOffset: 600,
        });
        expect(newestBudgeted.messages[1]).toEqual(m3);

        // Actionable continuation hint replaces legacy `…[truncated]`
        const quoted = formatQuotedSessionData('sub-42', newestBudgeted.messages, {
            commandPrefix: 'happy subsession read',
        });
        expect(quoted).not.toContain('…[truncated]');
        expect(quoted).toContain('showing chars 0..600 of 1500');
        expect(quoted).toContain('happy subsession read sub-42 --seq 2 --char-offset 600');

        // Forward pagination (priority: 'oldest') keeps earliest messages so nothing after afterSeq is skipped
        const forwardBudgeted = applyPeerReadBudget([m1, m2, m3], { maxTotalChars: 1_600, priority: 'oldest' });
        expect(forwardBudgeted.omittedByBudget).toBe(true);
        expect(forwardBudgeted.oldestSeq).toBe(1);
        expect(forwardBudgeted.newestSeq).toBe(2);
        expect(forwardBudgeted.messages[0]).toEqual(m1);
        expect(forwardBudgeted.messages[1]).toMatchObject({
            seq: 2,
            text: 'B'.repeat(600),
            totalChars: 1_500,
            charOffset: 0,
            truncated: true,
            nextCharOffset: 600,
        });

        // Lossless multi-chunk reassembly via charOffset
        const longPayload = Array.from({ length: 500 }, (_, i) => `chunk-${i};`).join('');
        const single = { seq: 9, createdAt: 900, role: 'assistant' as const, text: longPayload };
        let rebuilt = '';
        let offset = 0;
        let guard = 0;
        while (guard++ < 20) {
            const page = applyPeerReadBudget([single], { maxTotalChars: 1_000, charOffset: offset });
            const msg = page.messages[0];
            rebuilt += msg.text;
            if (!msg.truncated) {
                expect(msg.nextCharOffset).toBeUndefined();
                expect(msg.totalChars).toBe(longPayload.length);
                break;
            }
            offset = msg.nextCharOffset!;
        }
        expect(rebuilt).toBe(longPayload);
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
            isNotificationsMuted: () => false,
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

        // Read works & forwards new pagination/budget args, rejecting conflicting ranges
        const readRes = await invokeSessionBridgeAction<any>('session.read', {
            sessionId: 'sess-b',
            limit: 10,
            beforeSeq: 25,
            maxChars: 64_000,
        }, { env });
        expect(readRes.sessionId).toBe('sess-b');
        expect(readRes.quotedData).toContain('<quoted_session_data');
        expect(fakeClient.peerReadSession).toHaveBeenLastCalledWith({
            sessionId: 'sess-b',
            limit: 10,
            beforeSeq: 25,
            maxChars: 64_000,
        });

        await expect(
            invokeSessionBridgeAction('session.read', {
                sessionId: 'sess-b',
                afterSeq: 1,
                beforeSeq: 10,
            }, { env }),
        ).rejects.toMatchObject({ code: 'invalid_arguments' });

        await expect(
            invokeSessionBridgeAction('session.read', {
                sessionId: 'sess-b',
                seq: 5,
                afterSeq: 1,
            }, { env }),
        ).rejects.toMatchObject({ code: 'invalid_arguments' });

        // `context` surfaces currentAgent from session metadata
        const ctxRes = await invokeSessionBridgeAction<any>('context', {}, { env });
        expect(ctxRes.currentAgent).toBe('claude');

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

    it('normalizes batch aliases, qodercn schedules, strips redundant ok/depth, preserves server error details, and supports batch subsession control', async () => {
        const fakeClient = {
            sessionId: 'sess-caller',
            getMetadataSnapshot: () => ({ machineId: 'm1', path: '/repo', flavor: 'claude' }),
            isNotificationsMuted: () => false,
            isPeerPrivate: () => false,
            getPeerCallChain: () => null,
            scheduledTaskCreate: vi.fn(async (input: any) => ({ id: 'task-qcn', ...input })),
            peerSendToSession: vi.fn(async () => ({
                ok: true,
                accepted: true,
                sessionId: 'sess-b',
                chainId: 'chain-1',
                depth: 1,
                maxDepth: 6,
            })),
            subsessionCreate: vi.fn(async (tasks: any[]) => ({
                parentSessionId: 'sess-caller',
                batchId: 'batch-1',
                subsessions: tasks.map((t, i) => ({
                    sessionId: `sub-${i + 1}`,
                    machineId: t.machineId ?? 'm1',
                    directory: t.directory ?? '/repo',
                    agent: t.agent ?? 'claude',
                    ...(t.modelMode ? { modelMode: t.modelMode } : {}),
                    permissionMode: t.permissionMode ?? 'bypassPermissions',
                    status: 'running',
                })),
                next: { hint: 'Subsessions run asynchronously. End your turn and wait for <subsession-callback>; do not poll.' },
            })),
            subsessionList: vi.fn(async () => ({
                parentSessionId: 'sess-caller',
                summary: { total: 2, running: 2, completed: 0, failed: 0, stopped: 0, archived: 0 },
                subsessions: [
                    { sessionId: 'sub-1', batchId: 'batch-1', status: 'running' },
                    { sessionId: 'sub-2', batchId: 'batch-1', status: 'running' },
                ],
            })),
            subsessionSend: vi.fn(async () => ({
                ok: true,
                accepted: true,
                sessionId: 'sub-1',
                chainId: 'chain-sub',
                depth: 1,
                maxDepth: 6,
            })),
            subsessionControl: vi.fn(async (id: string, action: 'stop' | 'archive') => ({
                ok: true,
                sessionId: id,
                action,
                status: action === 'stop' ? 'stopped' : 'archived',
            })),
        } as unknown as ApiSessionClient;

        const server = await startHappyServer(fakeClient, { publishCliBridge: false });
        servers.push(server);
        const env = {
            [HAPPY_SESSION_ID_ENV]: 'sess-caller',
            [HAPPY_SESSION_BRIDGE_URL_ENV]: server.bridgeUrl,
            [HAPPY_SESSION_BRIDGE_TOKEN_ENV]: server.bridgeToken,
        };

        // #2: Batch subsession.create normalizes legacy provider/model/workingDirectory/message aliases
        const createdBatch = await invokeSessionBridgeAction<any>('subsession.create', {
            tasks: [
                { provider: 'codex', model: 'gpt-6.3-astra:high', workingDirectory: '/tmp/a', message: 'Task A' },
                { agent: 'claude', cwd: '/tmp/b', prompt: 'Task B' },
            ],
        }, { env });
        expect(fakeClient.subsessionCreate).toHaveBeenCalledWith([
            { agent: 'codex', modelMode: 'gpt-6.3-astra:high', directory: '/tmp/a', prompt: 'Task A' },
            { agent: 'claude', directory: '/tmp/b', prompt: 'Task B' },
        ]);
        expect(createdBatch.subsessions[0].modelMode).toBe('gpt-6.3-astra:high');
        expect(createdBatch.next?.hint).toContain('<subsession-callback>');

        // #6: schedule.create normalizes agent=qodercn -> agent=qoder + qoderBuild=cn
        await invokeSessionBridgeAction('schedule.create', {
            title: 'CN job',
            prompt: 'Check status',
            scheduleKind: 'daily',
            hour: 9,
            agent: 'qodercn',
        }, { env });
        expect(fakeClient.scheduledTaskCreate).toHaveBeenCalledWith(expect.objectContaining({
            agent: 'qoder',
            qoderBuild: 'cn',
        }));

        // #12: session.send / subsession.send strip redundant inner ok, and subsession.send omits depth/maxDepth
        const peerSent = await invokeSessionBridgeAction<any>('session.send', { sessionId: 'sess-b', message: 'hi' }, { env });
        expect(peerSent).not.toHaveProperty('ok');
        expect(peerSent).toMatchObject({ accepted: true, sessionId: 'sess-b', depth: 1, maxDepth: 6 });

        const subSent = await invokeSessionBridgeAction<any>('subsession.send', { subsessionId: 'sub-1', message: 'next' }, { env });
        expect(subSent).not.toHaveProperty('ok');
        expect(subSent).not.toHaveProperty('depth');
        expect(subSent).not.toHaveProperty('maxDepth');
        expect(subSent).toMatchObject({ accepted: true, sessionId: 'sub-1' });

        // #12 + #13: single stop omits redundant ok; batch stop by --batch stops all matching subsessions
        const singleStop = await invokeSessionBridgeAction<any>('subsession.stop', { subsessionId: 'sub-1' }, { env });
        expect(singleStop).toEqual({ sessionId: 'sub-1', action: 'stop', status: 'stopped' });

        const batchArchive = await invokeSessionBridgeAction<any>('subsession.archive', { batchId: 'batch-1' }, { env });
        expect(batchArchive).toEqual({
            action: 'archive',
            batchId: 'batch-1',
            results: [
                { sessionId: 'sub-1', action: 'archive', status: 'archived' },
                { sessionId: 'sub-2', action: 'archive', status: 'archived' },
            ],
        });

        // #12: wrapActionError preserves structured axios response.data in details
        const serverErr = Object.assign(new Error('Request failed'), {
            response: { data: { error: 'CONFLICT', reason: 'no_machine_online' } },
        });
        (fakeClient.scheduledTaskCreate as ReturnType<typeof vi.fn>).mockRejectedValueOnce(serverErr);
        await expect(
            invokeSessionBridgeAction('schedule.create', {
                title: 'Fail job',
                prompt: 'Run',
                scheduleKind: 'daily',
                hour: 9,
            }, { env }),
        ).rejects.toMatchObject({
            code: 'schedule_create_failed',
            details: { error: 'CONFLICT', reason: 'no_machine_online' },
        });
    });

    it('reports currentAgent as qodercn in happy context when metadata flavor is qoder with qoderBuild=cn and forwards subsession.read flags', async () => {
        const fakeClient = {
            sessionId: 'sess-qcn',
            getMetadataSnapshot: () => ({ machineId: 'm1', path: '/repo', flavor: 'qoder', qoderBuild: 'cn' }),
            isNotificationsMuted: () => false,
            orchestratorGetContext: vi.fn(async () => ({
                data: {
                    providers: ['qoder', 'qodercn'],
                    machines: [],
                },
            })),
            callMachineRpc: vi.fn(),
            subsessionRead: vi.fn(async (args: any) => ({
                sessionId: args.subsessionId,
                title: 'Child',
                status: 'completed',
                busy: false,
                busyReason: null,
                hasMore: false,
                oldestSeq: 5,
                newestSeq: 5,
                totalReturnedChars: 10,
                messageCount: 1,
                quotedData: '<quoted_session_data session_id="sub-1" untrusted="true">\n[#5 assistant] 0123456789\n</quoted_session_data>',
            })),
        } as unknown as ApiSessionClient;

        const server = await startHappyServer(fakeClient, { publishCliBridge: false });
        servers.push(server);
        const env = {
            [HAPPY_SESSION_ID_ENV]: 'sess-qcn',
            [HAPPY_SESSION_BRIDGE_URL_ENV]: server.bridgeUrl,
            [HAPPY_SESSION_BRIDGE_TOKEN_ENV]: server.bridgeToken,
        };

        const ctx = await invokeSessionBridgeAction<any>('context', {}, { env });
        expect(ctx.currentAgent).toBe('qodercn');

        await invokeSessionBridgeAction('subsession.read', {
            subsessionId: 'sub-1',
            seq: 5,
            charOffset: 32_000,
            maxChars: 120_000,
            includeMessages: true,
        }, { env });
        expect(fakeClient.subsessionRead).toHaveBeenCalledWith({
            subsessionId: 'sub-1',
            seq: 5,
            charOffset: 32_000,
            maxChars: 120_000,
            includeMessages: true,
        });

        await expect(
            invokeSessionBridgeAction('subsession.read', {
                subsessionId: 'sub-1',
                maxChars: 250_000,
            }, { env }),
        ).rejects.toMatchObject({ code: 'invalid_arguments' });
    });
});
