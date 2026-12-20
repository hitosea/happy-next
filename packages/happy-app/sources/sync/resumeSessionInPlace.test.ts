import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
    mockSessionGetResumeTarget,
    mockSessionWake,
    mockMachineResumeSessionInPlace,
    mockGetSessionDataKey,
    mockRefreshSessions,
} = vi.hoisted(() => ({
    mockSessionGetResumeTarget: vi.fn(),
    mockSessionWake: vi.fn(),
    mockMachineResumeSessionInPlace: vi.fn(),
    mockGetSessionDataKey: vi.fn(),
    mockRefreshSessions: vi.fn(async () => {}),
}));

vi.mock('@/sync/ops', () => ({
    sessionGetResumeTarget: mockSessionGetResumeTarget,
    sessionWake: mockSessionWake,
    machineResumeSessionInPlace: mockMachineResumeSessionInPlace,
}));

vi.mock('@/sync/sync', () => ({
    sync: {
        getSessionDataKey: mockGetSessionDataKey,
        refreshSessions: mockRefreshSessions,
    },
}));

vi.mock('@/sync/mcp/sessionMcp', () => ({
    resolveResumeMcpServers: vi.fn(async () => undefined),
}));

vi.mock('@/sync/prompt/systemPrompt', () => ({
    buildAppendSystemPrompt: vi.fn(() => undefined),
}));

import { tryResumeSessionInPlace } from './resumeSessionInPlace';

function makeSession(overrides: Record<string, any> = {}): any {
    return {
        id: 'sess-1',
        active: false,
        hibernated: false,
        permissionMode: 'bypassPermissions',
        metadata: {
            machineId: 'machine-1',
            path: '/work/repo',
            flavor: 'claude',
            claudeSessionId: 'claude-native-1',
            lifecycleState: 'archived',
        },
        ...overrides,
    };
}

describe('tryResumeSessionInPlace', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('falls back for active non-hibernated sessions, subsessions, and gemini', async () => {
        expect(await tryResumeSessionInPlace(makeSession({ active: true }))).toEqual({ status: 'fallback' });
        expect(await tryResumeSessionInPlace(makeSession({ parentSessionId: 'parent-1' }))).toEqual({ status: 'fallback' });
        expect(await tryResumeSessionInPlace(makeSession({
            metadata: { machineId: 'm1', path: '/work', flavor: 'gemini' },
        }))).toEqual({ status: 'fallback' });
        expect(mockSessionGetResumeTarget).not.toHaveBeenCalled();
    });

    it('revives a disconnected or archived session in place via E2E machineRPC', async () => {
        mockSessionGetResumeTarget.mockResolvedValue({
            ok: true,
            target: { id: 'sess-1', tag: 'tag-xyz', active: false, hibernated: false, isSubsession: false, subsessionStatus: null },
        });
        mockGetSessionDataKey.mockReturnValue(new Uint8Array([1, 2, 3, 4]));
        mockMachineResumeSessionInPlace.mockResolvedValue({ type: 'success', sessionId: 'sess-1' });

        const outcome = await tryResumeSessionInPlace(makeSession());
        expect(outcome).toEqual({ status: 'resumed', sessionId: 'sess-1' });
        expect(mockMachineResumeSessionInPlace).toHaveBeenCalledWith('machine-1', expect.objectContaining({
            sessionId: 'sess-1',
            sessionTag: 'tag-xyz',
            encryptionKeyBase64: expect.any(String),
            directory: '/work/repo',
            agent: 'claude',
            nativeSessionId: 'claude-native-1',
            permissionMode: 'bypassPermissions',
        }));
        expect(mockRefreshSessions).toHaveBeenCalledTimes(1);
    });

    it('falls back gracefully when remote CLI does not support resume-session-in-place', async () => {
        mockSessionGetResumeTarget.mockResolvedValue({
            ok: true,
            target: { id: 'sess-1', tag: 'tag-xyz', active: false, hibernated: false, isSubsession: false, subsessionStatus: null },
        });
        mockGetSessionDataKey.mockReturnValue(null);
        mockMachineResumeSessionInPlace.mockResolvedValue({
            type: 'error',
            reason: 'unsupported',
            errorMessage: 'RPC method not available',
            unsupported: true,
        });

        expect(await tryResumeSessionInPlace(makeSession())).toEqual({ status: 'fallback' });
    });

    it('returns explicit error when native session history is missing on disk', async () => {
        mockSessionGetResumeTarget.mockResolvedValue({
            ok: true,
            target: { id: 'sess-1', tag: 'tag-xyz', active: false, hibernated: false, isSubsession: false, subsessionStatus: null },
        });
        mockGetSessionDataKey.mockReturnValue(null);
        mockMachineResumeSessionInPlace.mockResolvedValue({
            type: 'error',
            reason: 'native_session_not_found',
            errorMessage: 'Claude session history is no longer available on this machine.',
        });

        expect(await tryResumeSessionInPlace(makeSession())).toEqual({
            status: 'error',
            reason: 'native_session_not_found',
            message: 'Claude session history is no longer available on this machine.',
        });
    });
});
