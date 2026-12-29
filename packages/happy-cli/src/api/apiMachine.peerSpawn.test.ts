import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiMachineClient } from './apiMachine';
import { openPeerPayload, sealPeerPayload, SESSION_PEER_SPAWN_RPC } from '@/cli/sessionPeer';

describe('ApiMachineClient SESSION_PEER_SPAWN_RPC', () => {
    const accountKey = new Uint8Array(32).fill(7);
    let tempCodexHome: string;
    const prevCodexHome = process.env.CODEX_HOME;

    beforeEach(() => {
        tempCodexHome = mkdtempSync(join(tmpdir(), 'happy-codex-home-'));
        process.env.CODEX_HOME = tempCodexHome;
    });

    afterEach(() => {
        if (prevCodexHome === undefined) {
            delete process.env.CODEX_HOME;
        } else {
            process.env.CODEX_HOME = prevCodexHome;
        }
        rmSync(tempCodexHome, { recursive: true, force: true });
        vi.restoreAllMocks();
    });

    function setupMachine(spawnSession: any) {
        const machineClient = new ApiMachineClient('fake-token', {
            id: 'machine-test',
            encryptionKey: accountKey,
            encryptionVariant: 'dataKey',
            metadata: { host: 'testbox', platform: 'linux', happyCliVersion: '0.0.0', happyHomeDir: tempCodexHome, homeDir: homedir() },
            metadataVersion: 0,
            daemonState: null,
            daemonStateVersion: 0,
        } as any);

        machineClient.setRPCHandlers({
            spawnSession,
            stopSession: () => true,
            requestShutdown: () => {},
            loadAccountKey: async () => accountKey,
        } as any);

        const rpcManager = (machineClient as any).rpcHandlerManager;
        return {
            invokeSpawn: (payload: Record<string, unknown>) =>
                rpcManager.invokeLocal(
                    SESSION_PEER_SPAWN_RPC,
                    sealPeerPayload({
                        v: 1,
                        purpose: 'session-peer-spawn',
                        fromSessionId: 'parent-1',
                        targetMachineId: 'machine-test',
                        issuedAt: Date.now(),
                        ...payload,
                    }, accountKey),
                ),
            invokeAppSpawn: (params: Record<string, unknown>) =>
                rpcManager.invokeLocal('spawn-happy-session', params),
        };
    }

    it('defaults omitted directory to remote homedir()', async () => {
        const spawnSession = vi.fn(async () => ({ type: 'success' as const, sessionId: 'sess-home' }));
        const { invokeSpawn } = setupMachine(spawnSession);

        const sealedRes = await invokeSpawn({ agent: 'claude' });
        const res = openPeerPayload<any>(sealedRes, accountKey, { purpose: 'session-peer-response' });

        expect(res).toMatchObject({ ok: true, sessionId: 'sess-home', directory: homedir() });
        expect(spawnSession).toHaveBeenCalledWith(expect.objectContaining({
            directory: homedir(),
            agent: 'claude',
        }));
    });

    it('resolves bare Codex thread UUID to rollout .jsonl file path when resuming a Codex subsession', async () => {
        const sessionsDir = join(tempCodexHome, 'sessions', '2026', '12', '13');
        mkdirSync(sessionsDir, { recursive: true });
        const threadId = '019a1111-2222-7333-8444-555566667777';
        const rolloutPath = join(sessionsDir, `rollout-2026-12-13T01-00-00-${threadId}.jsonl`);
        writeFileSync(rolloutPath, JSON.stringify({ type: 'session_meta', payload: { id: threadId } }) + '\n', 'utf8');

        const spawnSession = vi.fn(async () => ({ type: 'success' as const, sessionId: 'sess-codex-woken' }));
        const { invokeSpawn } = setupMachine(spawnSession);

        const sealedRes = await invokeSpawn({
            agent: 'codex',
            directory: tempCodexHome,
            resumeSubsessionId: 'sub-old-codex',
            resumeSessionId: threadId,
            subsession: { parentSessionId: 'parent-1', depth: 1 },
        });
        const res = openPeerPayload<any>(sealedRes, accountKey, { purpose: 'session-peer-response' });

        expect(res).toMatchObject({ ok: true, sessionId: 'sess-codex-woken' });
        expect(spawnSession).toHaveBeenCalledWith(expect.objectContaining({
            agent: 'codex',
            resumeSessionId: rolloutPath,
            skipForkSession: true,
            forkedFrom: { sessionId: 'sub-old-codex' },
        }));
    });

    it('drops resumeSessionId cleanly when a Codex rollout file is missing on disk', async () => {
        const spawnSession = vi.fn(async () => ({ type: 'success' as const, sessionId: 'sess-codex-fresh' }));
        const { invokeSpawn } = setupMachine(spawnSession);

        const sealedRes = await invokeSpawn({
            agent: 'codex',
            directory: tempCodexHome,
            resumeSubsessionId: 'sub-missing-codex',
            resumeSessionId: '019a9999-8888-7777-6666-555544443333',
        });
        const res = openPeerPayload<any>(sealedRes, accountKey, { purpose: 'session-peer-response' });

        expect(res).toMatchObject({ ok: true, sessionId: 'sess-codex-fresh' });
        expect(spawnSession).toHaveBeenCalledWith(expect.not.objectContaining({
            resumeSessionId: expect.anything(),
        }));
    });

    it('forwards req.permissionMode and req.modelMode into HAPPY_INITIAL_* environment variables on peer spawn', async () => {
        const spawnSession = vi.fn(async () => ({ type: 'success' as const, sessionId: 'sess-peer-perm' }));
        const { invokeSpawn } = setupMachine(spawnSession);

        const sealedRes = await invokeSpawn({
            agent: 'codex',
            directory: tempCodexHome,
            permissionMode: 'full-auto',
            modelMode: 'gpt-5.4:high',
        });
        const res = openPeerPayload<any>(sealedRes, accountKey, { purpose: 'session-peer-response' });

        expect(res).toMatchObject({ ok: true, sessionId: 'sess-peer-perm' });
        expect(spawnSession).toHaveBeenCalledWith(expect.objectContaining({
            agent: 'codex',
            environmentVariables: expect.objectContaining({
                HAPPY_INITIAL_PERMISSION_MODE: 'full-auto',
                HAPPY_INITIAL_MODEL_MODE: 'gpt-5.4:high',
            }),
        }));
    });

    it('strips HAPPY_SUBSESSION_* from ordinary spawn-happy-session RPC environmentVariables', async () => {
        const spawnSession = vi.fn(async () => ({ type: 'success' as const, sessionId: 'sess-normal' }));
        const { invokeAppSpawn } = setupMachine(spawnSession);

        const res = await invokeAppSpawn({
            directory: tempCodexHome,
            agent: 'antigravity',
            environmentVariables: {
                HAPPY_SUBSESSION_PARENT_ID: 'parent-lead',
                HAPPY_SUBSESSION_ROOT_ID: 'parent-lead',
                HAPPY_SUBSESSION_DEPTH: '1',
                GITHUB_TOKEN: 'ghp_keep_me',
            },
        });

        expect(res).toEqual({ type: 'success', sessionId: 'sess-normal' });
        expect(spawnSession).toHaveBeenCalledWith(expect.objectContaining({
            directory: tempCodexHome,
            agent: 'antigravity',
            environmentVariables: {
                GITHUB_TOKEN: 'ghp_keep_me',
            },
        }));
    });

    it('normalizes qodercn and forwards qoderBuild consistently on SESSION_PEER_SPAWN_RPC', async () => {
        const spawnSession = vi.fn(async () => ({ type: 'success' as const, sessionId: 'sess-qoder' }));
        const { invokeSpawn } = setupMachine(spawnSession);

        await invokeSpawn({ agent: 'qodercn', directory: tempCodexHome });
        expect(spawnSession).toHaveBeenLastCalledWith(expect.objectContaining({
            agent: 'qoder',
            qoderBuild: 'cn',
        }));

        await invokeSpawn({ agent: 'qoder', qoderBuild: 'cn', directory: tempCodexHome });
        expect(spawnSession).toHaveBeenLastCalledWith(expect.objectContaining({
            agent: 'qoder',
            qoderBuild: 'cn',
        }));

        await invokeSpawn({ agent: 'qoder', qoderBuild: 'intl', directory: tempCodexHome });
        expect(spawnSession).toHaveBeenLastCalledWith(expect.objectContaining({
            agent: 'qoder',
            qoderBuild: 'intl',
        }));
    });
});
