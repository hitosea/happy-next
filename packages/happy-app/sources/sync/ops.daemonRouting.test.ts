import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    getState: vi.fn(),
    machineRPC: vi.fn(),
    sessionRPC: vi.fn(),
    getMachineEncryption: vi.fn(),
    ensureMachineReady: vi.fn(),
}));

vi.mock('./apiSocket', () => ({
    apiSocket: {
        machineRPC: mocks.machineRPC,
        sessionRPC: mocks.sessionRPC,
    },
}));
vi.mock('./storage', () => ({ storage: { getState: mocks.getState } }));
vi.mock('./sync', () => ({
    sync: {
        ensureMachineReady: mocks.ensureMachineReady,
        encryption: {
            getSessionEncryption: vi.fn(),
            getMachineEncryption: mocks.getMachineEncryption,
        },
    },
}));

import {
    createSessionFileDownloadRpc,
    createSessionFilePreviewRpc,
    sessionBash,
    sessionGetDirectoryTree,
    sessionListDirectory,
    sessionReadFile,
    sessionRipgrep,
    sessionWriteFile,
} from './ops';

function mockOwnerSession(overrides?: { active?: boolean; hibernated?: boolean; machineActive?: boolean }) {
    mocks.getState.mockReturnValue({
        sessions: {
            s1: {
                active: overrides?.active ?? true,
                hibernated: overrides?.hibernated ?? true,
                metadata: { machineId: 'm1', path: '/workspace/repo' },
            },
        },
        sharedSessions: {},
        machines: {
            m1: { active: overrides?.machineActive ?? true },
        },
    });
    mocks.getMachineEncryption.mockReturnValue({ encryptRaw: vi.fn(), decryptRaw: vi.fn() });
}

describe('daemon-first lightweight session RPC routing', () => {
    beforeEach(() => {
        vi.resetAllMocks();
    });

    it('routes sessionBash, file ops, and ripgrep through machineRPC with resolved paths for hibernated owner sessions', async () => {
        mockOwnerSession({ active: true, hibernated: true });
        mocks.machineRPC
            .mockResolvedValueOnce({ success: true, stdout: 'ok', stderr: '', exitCode: 0 })
            .mockResolvedValueOnce({ success: true, content: 'aGVsbG8=' })
            .mockResolvedValueOnce({ success: true, hash: 'abc' })
            .mockResolvedValueOnce({ success: true, entries: [] })
            .mockResolvedValueOnce({ success: true, tree: { name: 'repo', path: '/workspace/repo', type: 'directory' } })
            .mockResolvedValueOnce({ success: true, stdout: 'src/index.ts\n', exitCode: 0 });

        await sessionBash('s1', { command: 'git status', timeout: 10_000 });
        await sessionReadFile('s1', 'src/index.ts');
        await sessionWriteFile('s1', 'src/index.ts', 'aGVsbG8=', 'oldhash');
        await sessionListDirectory('s1', 'src');
        await sessionGetDirectoryTree('s1', '.', 2);
        await sessionRipgrep('s1', ['--files']);

        expect(mocks.machineRPC).toHaveBeenNthCalledWith(
            1,
            'm1',
            'bash',
            { command: 'git status', cwd: '/workspace/repo', timeout: 10_000 },
            15_000,
        );
        expect(mocks.machineRPC).toHaveBeenNthCalledWith(2, 'm1', 'readFile', { path: '/workspace/repo/src/index.ts' });
        expect(mocks.machineRPC).toHaveBeenNthCalledWith(3, 'm1', 'writeFile', {
            path: '/workspace/repo/src/index.ts',
            content: 'aGVsbG8=',
            expectedHash: 'oldhash',
        });
        expect(mocks.machineRPC).toHaveBeenNthCalledWith(4, 'm1', 'listDirectory', { path: '/workspace/repo/src' });
        expect(mocks.machineRPC).toHaveBeenNthCalledWith(5, 'm1', 'getDirectoryTree', {
            path: '/workspace/repo',
            maxDepth: 2,
        });
        expect(mocks.machineRPC).toHaveBeenNthCalledWith(6, 'm1', 'ripgrep', {
            args: ['--files'],
            cwd: '/workspace/repo',
        });
        expect(mocks.sessionRPC).not.toHaveBeenCalled();
    });

    it('does not fall back to sessionRPC on command failure or timeout for hibernated sessions', async () => {
        mockOwnerSession({ active: true, hibernated: true });
        mocks.machineRPC.mockResolvedValueOnce({
            success: false,
            stdout: '',
            stderr: 'not a git repository',
            exitCode: 128,
        });

        const failedCmd = await sessionBash('s1', { command: 'git status' });
        expect(failedCmd.exitCode).toBe(128);
        expect(mocks.sessionRPC).not.toHaveBeenCalled();

        mocks.machineRPC.mockRejectedValueOnce(new Error('operation has timed out'));
        const timedOut = await sessionBash('s1', { command: 'sleep 60', timeout: 1000 });
        expect(timedOut.success).toBe(false);
        expect(mocks.sessionRPC).not.toHaveBeenCalled();
    });

    it('falls back to sessionRPC for live non-hibernated sessions when daemon method is unavailable', async () => {
        mockOwnerSession({ active: true, hibernated: false });
        mocks.machineRPC.mockRejectedValueOnce(new Error('RPC method not available'));
        mocks.sessionRPC.mockResolvedValueOnce({ success: true, content: 'ZmFsbGJhY2s=' });

        const res = await sessionReadFile('s1', 'README.md');
        expect(res).toEqual({ success: true, content: 'ZmFsbGJhY2s=' });
        expect(mocks.sessionRPC).toHaveBeenCalledWith('s1', 'readFile', { path: 'README.md' });
    });

    it('uses sessionRPC directly for shared sessions', async () => {
        mocks.getState.mockReturnValue({
            sessions: {},
            sharedSessions: {
                'shared-1': {
                    active: true,
                    accessLevel: 'view',
                    metadata: { machineId: 'm1', path: '/owner/repo' },
                },
            },
            machines: { m1: { active: true } },
        });
        mocks.sessionRPC.mockResolvedValueOnce({ success: true, entries: [] });

        await sessionListDirectory('shared-1', '/owner/repo');
        expect(mocks.machineRPC).not.toHaveBeenCalled();
        expect(mocks.sessionRPC).toHaveBeenCalledWith('shared-1', 'listDirectory', { path: '/owner/repo' });
    });

    it('pins preview and download chunk/close calls to the daemon that opened the token', async () => {
        mockOwnerSession({ active: false, hibernated: false });
        mocks.machineRPC
            .mockResolvedValueOnce({ success: true, token: 'tok-1', kind: 'text', mimeType: 'text/plain', size: 3 })
            .mockResolvedValueOnce({ success: true, data: 'abc', done: true })
            .mockResolvedValueOnce({ success: true })
            .mockResolvedValueOnce({ success: true, token: 'tok-2', kind: 'file', mimeType: 'application/octet-stream', size: 3 })
            .mockResolvedValueOnce({ success: true, data: 'xyz', done: true })
            .mockResolvedValueOnce({ success: true });

        const previewRpc = createSessionFilePreviewRpc('s1');
        await previewRpc.open({ path: 'README.md', repoPath: '/workspace/repo', version: 'worktree', compare: false });
        await previewRpc.chunk('tok-1', 0);
        await previewRpc.close('tok-1');

        const downloadRpc = createSessionFileDownloadRpc('s1');
        await downloadRpc.open({ path: 'archive.zip', repoPath: '/workspace/repo', version: 'worktree', compare: false });
        await downloadRpc.chunk('tok-2', 0);
        await downloadRpc.close('tok-2');

        expect(mocks.machineRPC).toHaveBeenCalledTimes(6);
        expect(mocks.sessionRPC).not.toHaveBeenCalled();
    });

    it('waits for ensureMachineReady on cold loads instead of prematurely falling back to sessionRPC', async () => {
        let machineLoaded = false;
        mocks.getState.mockImplementation(() => ({
            sessions: {
                s1: {
                    active: true,
                    hibernated: true,
                    metadata: { machineId: 'm1', path: '/workspace/repo' },
                },
            },
            sharedSessions: {},
            machines: machineLoaded ? { m1: { active: true } } : {},
        }));
        mocks.getMachineEncryption.mockImplementation(() => (machineLoaded ? { encryptRaw: vi.fn(), decryptRaw: vi.fn() } : null));
        mocks.ensureMachineReady.mockImplementation(async () => {
            machineLoaded = true;
            return true;
        });
        mocks.machineRPC.mockResolvedValueOnce({ success: true, stdout: 'main', stderr: '', exitCode: 0 });

        const res = await sessionBash('s1', { command: 'git branch --show-current' });

        expect(mocks.ensureMachineReady).toHaveBeenCalledWith('m1');
        expect(mocks.machineRPC).toHaveBeenCalledTimes(1);
        expect(mocks.sessionRPC).not.toHaveBeenCalled();
        expect(res.stdout).toBe('main');
    });

    it('fails cleanly without waking or calling sessionRPC when hibernated/archived session machine is offline', async () => {
        mockOwnerSession({ active: true, hibernated: true, machineActive: false });
        mocks.ensureMachineReady.mockResolvedValue(false);

        const res = await sessionBash('s1', { command: 'git status' });
        expect(res.success).toBe(false);
        expect(mocks.machineRPC).not.toHaveBeenCalled();
        expect(mocks.sessionRPC).not.toHaveBeenCalled();
    });
});
