import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    getState: vi.fn(),
    machineRPC: vi.fn(),
    sessionRPC: vi.fn(),
}));

vi.mock('./apiSocket', () => ({ apiSocket: { machineRPC: mocks.machineRPC, sessionRPC: mocks.sessionRPC } }));
vi.mock('./storage', () => ({ storage: { getState: mocks.getState } }));
vi.mock('./sync', () => ({ sync: { encryption: { getSessionEncryption: vi.fn() } } }));

import { sessionGetDiffDetail, sessionGetToolOutput } from './ops';

describe('daemon-first getDiffDetail and getToolOutput RPCs', () => {
    beforeEach(() => {
        vi.resetAllMocks();
    });

    it('uses machineRPC for owner sessions without waking the session process', async () => {
        mocks.getState.mockReturnValue({
            sessions: { s1: { metadata: { machineId: 'm1' } } },
        });
        mocks.machineRPC
            .mockResolvedValueOnce({ success: true, diff: '+ok', additions: 1, deletions: 0 })
            .mockResolvedValueOnce({ success: true, toolName: 'Bash', result: { stdout: 'hi' } });

        const diff = await sessionGetDiffDetail('s1', { callId: 'c1', filePath: 'a.ts' });
        const output = await sessionGetToolOutput('s1', { callId: 'c2' });

        expect(diff).toEqual({ success: true, diff: '+ok', additions: 1, deletions: 0 });
        expect(output).toEqual({ success: true, toolName: 'Bash', result: { stdout: 'hi' } });
        expect(mocks.machineRPC).toHaveBeenNthCalledWith(1, 'm1', 'getDiffDetail', { sessionId: 's1', callId: 'c1', filePath: 'a.ts' });
        expect(mocks.machineRPC).toHaveBeenNthCalledWith(2, 'm1', 'getToolOutput', { sessionId: 's1', callId: 'c2' });
        expect(mocks.sessionRPC).not.toHaveBeenCalled();
    });

    it('falls back to sessionRPC when daemon does not support the method yet', async () => {
        mocks.getState.mockReturnValue({
            sessions: { s1: { metadata: { machineId: 'm1' } } },
        });
        mocks.machineRPC.mockRejectedValue(new Error('RPC method not available'));
        mocks.sessionRPC
            .mockResolvedValueOnce({ success: true, diff: '+fallback' })
            .mockResolvedValueOnce({ success: true, result: { ok: true } });

        expect(await sessionGetDiffDetail('s1', { callId: 'c1', filePath: 'a.ts' })).toEqual({ success: true, diff: '+fallback' });
        expect(await sessionGetToolOutput('s1', { callId: 'c2' })).toEqual({ success: true, result: { ok: true } });
        expect(mocks.sessionRPC).toHaveBeenNthCalledWith(1, 's1', 'getDiffDetail', { callId: 'c1', filePath: 'a.ts' });
        expect(mocks.sessionRPC).toHaveBeenNthCalledWith(2, 's1', 'getToolOutput', { callId: 'c2' });
    });

    it('uses sessionRPC directly for shared sessions without owner machineId', async () => {
        mocks.getState.mockReturnValue({ sessions: {} });
        mocks.sessionRPC.mockResolvedValue({ success: true, diff: '+shared' });

        expect(await sessionGetDiffDetail('shared-1', { callId: 'c1', filePath: 'a.ts' })).toEqual({ success: true, diff: '+shared' });
        expect(mocks.machineRPC).not.toHaveBeenCalled();
        expect(mocks.sessionRPC).toHaveBeenCalledWith('shared-1', 'getDiffDetail', { callId: 'c1', filePath: 'a.ts' });
    });
});
