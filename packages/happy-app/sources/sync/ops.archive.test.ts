import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getState: vi.fn(), applySessions: vi.fn(), sessionRPC: vi.fn(), machineRPC: vi.fn(), request: vi.fn(),
    emitWithAck: vi.fn(), encryptRaw: vi.fn(), decryptRaw: vi.fn(), getSessionEncryption: vi.fn() }));
vi.mock('./apiSocket', () => ({ apiSocket: mocks }));
vi.mock('./sync', () => ({ sync: { encryption: { getSessionEncryption: mocks.getSessionEncryption } } }));
vi.mock('./storage', () => ({ storage: { getState: () => ({ applySessions: mocks.applySessions, ...mocks.getState() }) } }));
import { sessionArchive, sessionKill, machineForkCodexSession, machineDuplicateCodexSession } from './ops';
import { getSessionQuickActionKinds } from '@/components/sessionQuickActions';
import { canArchiveSession, canEditSession } from '@/utils/sessionLifecycle';
import type { Session } from './storageTypes';

describe('stop-based archive with Codex native synchronization', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        mocks.getState.mockReturnValue({ sessions: { s1: { metadataVersion: 4, metadata: { flavor: 'codex', machineId: 'm1', codexSessionId: 'native-1', lifecycleState: 'running' } } } });
        mocks.sessionRPC.mockResolvedValue({ success: true });
        mocks.machineRPC.mockResolvedValue({ success: true, stopped: true });
        mocks.getSessionEncryption.mockReturnValue({ encryptRaw: mocks.encryptRaw, decryptRaw: mocks.decryptRaw });
        mocks.encryptRaw.mockImplementation(async value => JSON.stringify(value));
        mocks.decryptRaw.mockImplementation(async value => JSON.parse(value));
        mocks.emitWithAck.mockResolvedValue({ result: 'success', version: 5 });
        vi.useFakeTimers({ now: 1_000, toFake: ['Date'] });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('stops first, then archives through the machine without a server archive endpoint', async () => {
        expect(await sessionArchive('s1')).toEqual({ success: true });
        expect(mocks.sessionRPC).toHaveBeenCalledWith('s1', 'killSession', {});
        expect(mocks.machineRPC).toHaveBeenCalledWith('m1', 'codex-archive-session', { sessionId: 's1', nativeSessionId: 'native-1' }, 120_000);
        expect(mocks.sessionRPC.mock.invocationCallOrder[0]).toBeLessThan(mocks.machineRPC.mock.invocationCallOrder[0]);
        expect(mocks.request).not.toHaveBeenCalled();
    });

    it.each(['claude', 'gemini', 'qoder'])('stops a %s session and persists the archive itself', async flavor => {
        mocks.getState.mockReturnValue({ sessions: { s1: { metadataVersion: 2, metadata: { flavor } } } });
        expect(await sessionArchive('s1')).toEqual({ success: true });
        expect(mocks.machineRPC).not.toHaveBeenCalled();
        expect(mocks.emitWithAck).toHaveBeenCalledWith('update-metadata', {
            sid: 's1', expectedVersion: 2,
            metadata: JSON.stringify({ flavor, lifecycleState: 'archived', lifecycleStateSince: 1_000 }),
        });
    });

    it('applies the archived lifecycle locally once the server takes it', async () => {
        mocks.getState.mockReturnValue({ sessions: { s1: { id: 's1', metadataVersion: 2, metadata: { flavor: 'claude' } } } });
        expect(await sessionArchive('s1')).toEqual({ success: true });
        expect(mocks.applySessions).toHaveBeenCalledWith([{
            id: 's1', metadataVersion: 5, metadata: { flavor: 'claude', lifecycleState: 'archived', lifecycleStateSince: 1_000 },
        }]);
    });

    it('reports a successful non-Codex stop whose archive was not persisted, and skips it after a failed stop', async () => {
        mocks.getState.mockReturnValue({ sessions: { s1: { metadataVersion: 2, metadata: { flavor: 'claude' } } } });
        mocks.emitWithAck.mockRejectedValue(new Error('Disconnected'));
        expect(await sessionArchive('s1')).toEqual({ success: true, archiveMetadataError: 'Disconnected' });
        mocks.emitWithAck.mockClear();
        mocks.sessionRPC.mockResolvedValue({ success: false, message: 'offline' });
        expect(await sessionArchive('s1')).toEqual({ success: false, message: 'offline' });
        expect(mocks.emitWithAck).not.toHaveBeenCalled();
    });

    it.each(['claude', 'gemini', 'qoder'])('archives a disconnected %s session without its process', async flavor => {
        mocks.getState.mockReturnValue({ sessions: { s1: { active: false, metadataVersion: 2, metadata: { flavor } } } });
        mocks.sessionRPC.mockRejectedValue(new Error('RPC method not available'));
        expect(await sessionArchive('s1')).toEqual({ success: true });
        expect(mocks.emitWithAck).toHaveBeenCalledWith('update-metadata', {
            sid: 's1', expectedVersion: 2,
            metadata: JSON.stringify({ flavor, lifecycleState: 'archived', lifecycleStateSince: 1_000 }),
        });
    });

    it('archives a session still shown live whose process does not answer', async () => {
        mocks.getState.mockReturnValue({ sessions: { s1: { active: true, metadataVersion: 2, metadata: { flavor: 'claude' } } } });
        mocks.sessionRPC.mockRejectedValue(new Error('RPC method not available'));
        expect(await sessionArchive('s1')).toEqual({ success: true });
        expect(mocks.emitWithAck).toHaveBeenCalledWith('update-metadata', {
            sid: 's1', expectedVersion: 2,
            metadata: JSON.stringify({ flavor: 'claude', lifecycleState: 'archived', lifecycleStateSince: 1_000 }),
        });
    });

    it('fails the archive of a disconnected session when its archived mark is not written', async () => {
        mocks.getState.mockReturnValue({ sessions: { s1: { active: false, metadataVersion: 2, metadata: { flavor: 'claude' } } } });
        mocks.sessionRPC.mockRejectedValue(new Error('RPC method not available'));
        mocks.emitWithAck.mockRejectedValue(new Error('version-mismatch'));
        expect(await sessionArchive('s1')).toEqual({ success: false, message: 'version-mismatch' });
    });

    it('archives a disconnected Codex session in Happy when its machine is unreachable too', async () => {
        const s1 = { ...mocks.getState().sessions.s1, active: false };
        mocks.getState.mockReturnValue({ sessions: { s1 } });
        mocks.sessionRPC.mockRejectedValue(new Error('RPC method not available'));
        mocks.machineRPC.mockRejectedValue(new Error('RPC method not available'));
        expect(await sessionArchive('s1')).toEqual({ success: true, nativeArchiveError: 'daemon-rpc-unavailable' });
        expect(mocks.emitWithAck).toHaveBeenCalledWith('update-metadata', {
            sid: 's1', expectedVersion: 4,
            metadata: JSON.stringify({ ...s1.metadata, lifecycleState: 'archived', lifecycleStateSince: 1_000 }),
        });
    });

    it.each([
        [{ success: false, stopped: false, error: 'session-identity-unavailable' }, { success: true, nativeArchiveError: 'session-identity-unavailable' }],
        [{ success: false, stopped: true, error: 'native-archive-failed' }, { success: true, nativeArchiveError: 'native-archive-failed' }],
        [{ success: true }, { success: true }],
    ])('archives a disconnected Codex session in Happy whatever its daemon answers: %o', async (answer, expected) => {
        const s1 = { ...mocks.getState().sessions.s1, active: false };
        mocks.getState.mockReturnValue({ sessions: { s1 } });
        mocks.sessionRPC.mockRejectedValue(new Error('RPC method not available'));
        mocks.machineRPC.mockResolvedValue(answer);
        expect(await sessionArchive('s1')).toEqual(expected);
        expect(mocks.emitWithAck).toHaveBeenCalledWith('update-metadata', {
            sid: 's1', expectedVersion: 4,
            metadata: JSON.stringify({ ...s1.metadata, lifecycleState: 'archived', lifecycleStateSince: 1_000 }),
        });
    });

    it('does not add native side effects to ordinary stop operations', async () => {
        await sessionKill('s1');
        expect(mocks.machineRPC).not.toHaveBeenCalled();
    });

    it('can retry native archive after the session RPC has exited', async () => {
        mocks.sessionRPC.mockRejectedValue(new Error('RPC method not available'));
        expect(await sessionArchive('s1')).toEqual({ success: true });
        expect(mocks.machineRPC).toHaveBeenCalledOnce();
        const current = mocks.getState().sessions.s1 as Session;
        expect(mocks.emitWithAck).toHaveBeenCalledWith('update-metadata', {
            sid: 's1', expectedVersion: 4,
            metadata: JSON.stringify({ ...current.metadata, lifecycleState: 'archived', lifecycleStateSince: 1_000 }),
        });
        expect(mocks.machineRPC.mock.invocationCallOrder[0]).toBeLessThan(mocks.emitWithAck.mock.invocationCallOrder[0]);
        // Apply the persisted metadata as received through session synchronization.
        current.metadata = await mocks.decryptRaw(mocks.emitWithAck.mock.calls[0][1].metadata);
        expect(canEditSession(current)).toBe(false);
    });

    it('retries lifecycle persistence without overwriting concurrent metadata changes', async () => {
        const latest = { ...mocks.getState().sessions.s1.metadata, name: 'updated elsewhere' };
        mocks.emitWithAck.mockResolvedValueOnce({ result: 'version-mismatch', version: 6, metadata: JSON.stringify(latest) });
        expect(await sessionArchive('s1')).toEqual({ success: true });
        expect(mocks.emitWithAck).toHaveBeenLastCalledWith('update-metadata', {
            sid: 's1', expectedVersion: 6, metadata: JSON.stringify({ ...latest, lifecycleState: 'archived', lifecycleStateSince: 1_000 }),
        });
    });

    it('preserves the confirmed stop on metadata failure', async () => {
        mocks.emitWithAck.mockRejectedValue(new Error('Disconnected'));
        expect(await sessionArchive('s1')).toEqual({ success: true, nativeArchiveError: 'archive-metadata-update-failed: Disconnected' });
    });

    it('fails the archive of a session whose process does not answer when its archived mark is not written', async () => {
        mocks.sessionRPC.mockResolvedValue({ success: false, message: 'RPC method not available' });
        mocks.emitWithAck.mockRejectedValue(new Error('Disconnected'));
        expect(await sessionArchive('s1')).toEqual({ success: false, message: 'Disconnected' });
    });

    it('preserves the confirmed target stop when another session uses its native thread', async () => {
        mocks.machineRPC.mockResolvedValue({ success: false, stopped: true, error: 'native-session-in-use' });
        expect(await sessionArchive('s1')).toEqual({ success: true, nativeArchiveError: 'native-session-in-use' });
        expect(mocks.emitWithAck).not.toHaveBeenCalled();
    });

    it('archives a session whose process does not answer when another session uses its native thread', async () => {
        mocks.sessionRPC.mockResolvedValue({ success: false, message: 'RPC method not available' });
        mocks.machineRPC.mockResolvedValue({ success: false, stopped: true, error: 'native-session-in-use' });
        expect(await sessionArchive('s1')).toEqual({ success: true, nativeArchiveError: 'native-session-in-use' });
        expect(mocks.emitWithAck).toHaveBeenCalledOnce();
    });

    it('does not archive after an unacknowledged stop failure', async () => {
        mocks.sessionRPC.mockRejectedValue(new Error('Disconnected'));
        expect(await sessionArchive('s1')).toEqual({ success: false, message: 'Disconnected' });
        expect(mocks.machineRPC).not.toHaveBeenCalled();
    });

    it.each(['session-identity-unavailable', 'session-provider-mismatch', 'native-session-id-unavailable'])('keeps an acknowledged stop when native archive reports %s', async error => {
        mocks.machineRPC.mockResolvedValue({ success: false, stopped: false, error });
        expect(await sessionArchive('s1')).toEqual({ success: true, nativeArchiveError: error });
    });

    // A process that does not answer is archived in Happy whatever its daemon says: the mark is the
    // archive, and a process only cut off stops itself on seeing it once it reconnects.
    it.each(['session-identity-unavailable', 'session-provider-mismatch', 'native-session-id-unavailable'])('archives a session whose process does not answer when native archive reports %s', async error => {
        mocks.sessionRPC.mockRejectedValue(new Error('RPC method not available'));
        mocks.machineRPC.mockResolvedValue({ success: false, stopped: false, error });
        expect(await sessionArchive('s1')).toEqual({ success: true, nativeArchiveError: error });
        expect(mocks.emitWithAck).toHaveBeenCalledOnce();
    });

    it('preserves daemon stop rejection after an acknowledged session stop', async () => {
        for (const error of ['native-session-in-use', 'stop-not-confirmed', 'stop-failed', 'process-verification-unsupported', 'unknown-error']) {
            mocks.machineRPC.mockResolvedValue({ success: false, stopped: false, error });
            expect(await sessionArchive('s1')).toEqual({ success: false, message: error });
        }
    });

    it('archives a session whose process does not answer whatever its daemon rejects', async () => {
        mocks.sessionRPC.mockResolvedValue({ success: false, message: 'RPC method not available' });
        for (const error of ['native-session-in-use', 'stop-not-confirmed', 'stop-failed', 'process-verification-unsupported', 'unknown-error']) {
            mocks.machineRPC.mockResolvedValue({ success: false, stopped: false, error });
            expect(await sessionArchive('s1')).toEqual({ success: true, nativeArchiveError: error });
        }
    });

    it.each(['daemon offline', 'RPC timeout', 'RPC method not available'])('archives a session whose process does not answer when its daemon reports %s', async message => {
        mocks.sessionRPC.mockRejectedValue(new Error('RPC method not available'));
        mocks.machineRPC.mockRejectedValue(new Error(message));
        expect(await sessionArchive('s1')).toEqual({ success: true, nativeArchiveError: message === 'RPC method not available' ? 'daemon-rpc-unavailable' : message });
    });

    it('archives a session whose process does not answer on a legacy daemon response', async () => {
        mocks.sessionRPC.mockRejectedValue(new Error('RPC method not available'));
        mocks.machineRPC.mockResolvedValue({ success: true });
        expect(await sessionArchive('s1')).toEqual({ success: true });
        expect(mocks.emitWithAck).toHaveBeenCalledOnce();
    });

    it('warns on native failure when only the daemon confirmed the stop', async () => {
        mocks.sessionRPC.mockRejectedValue(new Error('RPC method not available'));
        mocks.machineRPC.mockResolvedValue({ success: false, stopped: true, error: 'native-archive-failed' });
        expect(await sessionArchive('s1')).toEqual({ success: true, nativeArchiveError: 'native-archive-failed' });
    });

    it('reports native failure separately without rolling back the stop', async () => {
        mocks.machineRPC.mockResolvedValue({ success: false, stopped: true, error: 'native-archive-failed' });
        expect(await sessionArchive('s1')).toEqual({ success: true, nativeArchiveError: 'native-archive-failed' });
    });

    it.each(['daemon offline', 'RPC timeout'])('hides archive everywhere once archived, even after native failure %s', async error => {
        const current = mocks.getState().sessions.s1 as Session;
        current.active = true;
        mocks.machineRPC.mockRejectedValueOnce(new Error(error));
        expect(await sessionArchive('s1')).toEqual({ success: true, nativeArchiveError: error });

        current.active = false;
        current.metadata!.lifecycleState = 'archived';
        expect(canArchiveSession(current, false)).toBe(false);
        expect(getSessionQuickActionKinds({ session: current, isConnected: false, isLocalMachine: false })).not.toContain('archiveSession');
    });

    it('does not swallow an unavailable daemon RPC as native success', async () => {
        mocks.machineRPC.mockRejectedValue(new Error('RPC method not available'));
        expect(await sessionArchive('s1')).toEqual({ success: true, nativeArchiveError: 'RPC method not available' });
    });

    it('reports a missing machine after stopping', async () => {
        mocks.getState.mockReturnValue({ sessions: { s1: { metadata: { flavor: 'codex' } } } });
        expect(await sessionArchive('s1')).toEqual({ success: true, nativeArchiveError: 'machine-id-unavailable' });
        expect(mocks.machineRPC).not.toHaveBeenCalled();
    });

    it('allows native restore to finish within the resume RPC timeout', async () => {
        await machineForkCodexSession('m1', 'native-1', { restoreArchived: true });
        expect(mocks.machineRPC).toHaveBeenCalledWith('m1', 'codex-fork-session', { codexSessionId: 'native-1', restoreArchived: true }, 120000);
    });

    it('does not request restoration for ordinary forks', async () => {
        await machineForkCodexSession('m1', 'native-1');
        expect(mocks.machineRPC).toHaveBeenCalledWith('m1', 'codex-fork-session', { codexSessionId: 'native-1', restoreArchived: undefined }, 120000);
    });

    it('passes caller timeouts through to the duplicate RPC', async () => {
        await machineDuplicateCodexSession('m1', 'native-1', 'message-1', { timeoutMs: 45000 });
        expect(mocks.machineRPC).toHaveBeenCalledWith('m1', 'codex-duplicate-session', { codexSessionId: 'native-1', truncateBeforeUuid: 'message-1' }, 45000);
    });

    it('ends a hibernated non-Codex session on the server without calling killSession RPC', async () => {
        mocks.getState.mockReturnValue({
            sessions: {
                s1: { id: 's1', active: true, hibernated: true, metadataVersion: 2, metadata: { flavor: 'claude' } },
            },
        });
        mocks.request.mockResolvedValue({ ok: true });

        expect(await sessionArchive('s1')).toEqual({ success: true });
        expect(mocks.sessionRPC).not.toHaveBeenCalled();
        expect(mocks.request).toHaveBeenCalledWith('/v1/sessions/s1/end', { method: 'POST' });
        expect(mocks.emitWithAck).toHaveBeenCalledWith('update-metadata', {
            sid: 's1',
            expectedVersion: 2,
            metadata: JSON.stringify({ flavor: 'claude', lifecycleState: 'archived', lifecycleStateSince: 1_000 }),
        });
    });

    it('ends a hibernated Codex session on the server after native archive without calling killSession RPC', async () => {
        mocks.getState.mockReturnValue({
            sessions: {
                s1: {
                    id: 's1',
                    active: true,
                    hibernated: true,
                    metadataVersion: 4,
                    metadata: { flavor: 'codex', machineId: 'm1', codexSessionId: 'native-1', lifecycleState: 'running' },
                },
            },
        });
        mocks.request.mockResolvedValue({ ok: true });

        expect(await sessionArchive('s1')).toEqual({ success: true });
        expect(mocks.sessionRPC).not.toHaveBeenCalled();
        expect(mocks.machineRPC).toHaveBeenCalledWith('m1', 'codex-archive-session', { sessionId: 's1', nativeSessionId: 'native-1' }, 120_000);
        expect(mocks.request).toHaveBeenCalledWith('/v1/sessions/s1/end', { method: 'POST' });
    });
});
