import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock all external dependencies before importing the module under test.
vi.mock('./ops', () => ({
    sessionBash: vi.fn(),
    machineBash: vi.fn(),
}));

vi.mock('./storage', () => ({
    getSession: vi.fn(),
    storage: {
        getState: vi.fn(() => ({
            sessions: {},
            sharedSessions: {},
            machines: {},
            applyGitStatus: vi.fn(),
        })),
    },
}));

vi.mock('./projectManager', () => ({
    projectManager: { updateProjectGitStatus: vi.fn() },
    createProjectKey: (machineId: string, path: string) => `${machineId}:${path}`,
}));

vi.mock('@/utils/workspaceRepos', () => ({
    getWorkspaceRepos: () => [],
}));

vi.mock('./gitStatusRefreshPolicy', () => ({
    decideNotGitRefreshOutcome: () => ({ action: 'clear', nextConsecutiveNotGitDetections: 1 }),
}));

vi.mock('./gitStatusSessionSelection', () => ({
    selectPreferredGitStatusSession: (candidates: Array<{ sessionId: string; session: unknown }>) =>
        candidates[0] ?? null,
}));

vi.mock('./sync', () => ({
    sync: {
        getSessionDataKey: vi.fn(() => new Uint8Array([1])),
        encryption: {
            getMachineEncryption: vi.fn(() => ({ encryptRaw: vi.fn(), decryptRaw: vi.fn() })),
        },
    },
}));

import { GitStatusSync } from './gitStatusSync';
import { getSession, storage } from './storage';
import { machineBash, sessionBash } from './ops';
import { sync as globalSync } from './sync';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const MACHINE = 'machine-1';
const PROJECT_PATH = '/repo';

/** Delimiter used by the combined git command (must match the class constant). */
const DELIM = '__GIT_SECT_d4e8f2a1b7c3__';

function makeSession(options?: {
    machineId?: string;
    path?: string;
    active?: boolean;
    hibernated?: boolean;
    accessLevel?: 'view' | 'edit' | 'admin';
}) {
    return {
        metadata: {
            machineId: options?.machineId ?? MACHINE,
            path: options?.path ?? PROJECT_PATH,
        },
        active: options?.active ?? true,
        hibernated: options?.hibernated ?? false,
        accessLevel: options?.accessLevel,
    };
}

/** Build a successful combined-command stdout that `fetchGitStatusForProject` expects. */
function makeGitOutput() {
    const revParse = 'true';
    const status = '# branch.oid abc123\n# branch.head main';
    const diff = '';
    const cachedDiff = '';
    return [revParse, status, diff, cachedDiff].join(DELIM);
}

function mockState(options: {
    sessions?: Record<string, any>;
    sharedSessions?: Record<string, any>;
    machines?: Record<string, { active: boolean }>;
    applyGitStatus?: ReturnType<typeof vi.fn>;
}) {
    const sessions = options.sessions ?? {};
    const sharedSessions = options.sharedSessions ?? {};
    const machines = options.machines ?? { [MACHINE]: { active: true } };
    const applyGitStatus = options.applyGitStatus ?? vi.fn();

    vi.mocked(getSession).mockImplementation((id) => (sessions[id] ?? sharedSessions[id] ?? null));
    vi.mocked(storage.getState).mockReturnValue({
        sessions,
        sharedSessions,
        machines,
        applyGitStatus,
    } as any);

    return { applyGitStatus };
}

function mockSessionFound(sessionId: string, session = makeSession(), machineOnline = true) {
    return mockState({
        sessions: { [sessionId]: session },
        machines: { [session.metadata.machineId]: { active: machineOnline } },
    });
}

function mockMachineBashSuccess() {
    vi.mocked(machineBash).mockResolvedValue({
        success: true,
        exitCode: 0,
        stdout: makeGitOutput(),
        stderr: '',
    });
}

function mockSessionBashSuccess() {
    vi.mocked(sessionBash).mockResolvedValue({
        success: true,
        exitCode: 0,
        stdout: makeGitOutput(),
        stderr: '',
    });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('GitStatusSync', () => {
    let gitSync: GitStatusSync;

    beforeEach(() => {
        vi.useFakeTimers();
        gitSync = new GitStatusSync();
        vi.mocked(getSession).mockReset();
        vi.mocked(machineBash).mockReset();
        vi.mocked(sessionBash).mockReset();
        vi.mocked(globalSync.getSessionDataKey).mockReturnValue(new Uint8Array([1]));
        vi.mocked(globalSync.encryption.getMachineEncryption).mockReturnValue({ encryptRaw: vi.fn(), decryptRaw: vi.fn() } as any);
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    // -----------------------------------------------------------------------
    // Daemon-first routing & zero-wake guarantees
    // -----------------------------------------------------------------------

    describe('daemon-first routing', () => {
        it('fetches git status via machine daemon for active, hibernated, and offline sessions without calling sessionBash', async () => {
            mockMachineBashSuccess();

            // Hibernated session (even without session data key)
            const hibernatedId = 'session-hibernated';
            const { applyGitStatus: applyHibernated } = mockSessionFound(
                hibernatedId,
                makeSession({ active: true, hibernated: true }),
            );
            vi.mocked(globalSync.getSessionDataKey).mockReturnValue(null);

            gitSync.invalidate(hibernatedId);
            await vi.advanceTimersByTimeAsync(0);

            expect(machineBash).toHaveBeenCalledTimes(1);
            expect(machineBash).toHaveBeenCalledWith(MACHINE, expect.any(String), PROJECT_PATH, 30_000);
            expect(sessionBash).not.toHaveBeenCalled();
            expect(applyHibernated).toHaveBeenCalledWith(hibernatedId, expect.objectContaining({ branch: 'main' }));

            // Offline / archived session on demand
            const offlineId = 'session-offline';
            const { applyGitStatus: applyOffline } = mockSessionFound(
                offlineId,
                makeSession({ path: '/repo-archived', active: false, hibernated: false }),
            );

            gitSync.invalidate(offlineId);
            await vi.advanceTimersByTimeAsync(0);

            expect(machineBash).toHaveBeenCalledTimes(2);
            expect(machineBash).toHaveBeenLastCalledWith(MACHINE, expect.any(String), '/repo-archived', 30_000);
            expect(sessionBash).not.toHaveBeenCalled();
            expect(applyOffline).toHaveBeenCalledWith(offlineId, expect.objectContaining({ branch: 'main' }));
        });

        it('falls back to sessionBash for live shared sessions and skips hibernated shared sessions', async () => {
            mockSessionBashSuccess();

            const liveSharedId = 'shared-live';
            mockState({
                sharedSessions: {
                    [liveSharedId]: makeSession({ accessLevel: 'view', active: true, hibernated: false }),
                },
            });

            gitSync.invalidate(liveSharedId);
            await vi.advanceTimersByTimeAsync(0);

            expect(machineBash).not.toHaveBeenCalled();
            expect(sessionBash).toHaveBeenCalledTimes(1);

            // Hibernated shared session must not wake the session CLI
            const hibernatedSharedId = 'shared-hibernated';
            mockState({
                sharedSessions: {
                    [hibernatedSharedId]: makeSession({
                        path: '/repo-shared-hibernated',
                        accessLevel: 'view',
                        active: true,
                        hibernated: true,
                    }),
                },
            });

            gitSync.invalidate(hibernatedSharedId);
            await vi.advanceTimersByTimeAsync(0);

            expect(sessionBash).toHaveBeenCalledTimes(1);
        });

        it('skips fallback git fetch when machine is offline and session encryption data key is unavailable', async () => {
            const sid = 'session-encryption-missing';
            mockSessionFound(sid, makeSession({ active: true }), false);
            vi.mocked(globalSync.getSessionDataKey).mockReturnValueOnce(null);

            gitSync.invalidate(sid);
            await vi.advanceTimersByTimeAsync(0);

            expect(machineBash).not.toHaveBeenCalled();
            expect(sessionBash).not.toHaveBeenCalled();
        });

        it('clears git status and stops retrying when directory no longer exists (ENOENT)', async () => {
            const sid = 'session-deleted-worktree';
            const { applyGitStatus } = mockSessionFound(sid, makeSession({ active: false }));

            vi.mocked(machineBash).mockResolvedValue({
                success: false,
                exitCode: 1,
                stdout: '',
                stderr: 'spawn /bin/sh ENOENT',
                error: 'spawn /bin/sh ENOENT',
            });

            gitSync.invalidate(sid);
            await vi.advanceTimersByTimeAsync(0);

            expect(applyGitStatus).toHaveBeenCalledWith(sid, null);

            // Ensure no retry timer was scheduled.
            await vi.advanceTimersByTimeAsync(60_000);
            expect(machineBash).toHaveBeenCalledTimes(1);
        });
    });

    // -----------------------------------------------------------------------
    // Stale & bulk invalidation
    // -----------------------------------------------------------------------

    describe('invalidateIfStale & invalidateForSessions', () => {
        it('only refreshes stale or unfetched sessions on invalidateIfStale', async () => {
            const sid = 'session-hover';
            mockSessionFound(sid, makeSession({ active: true, hibernated: true }));
            mockMachineBashSuccess();

            gitSync.invalidateIfStale(sid, 15_000);
            await vi.advanceTimersByTimeAsync(0);
            expect(machineBash).toHaveBeenCalledTimes(1);

            // Within 15s freshness window -> no refresh
            await vi.advanceTimersByTimeAsync(5_000);
            gitSync.invalidateIfStale(sid, 15_000);
            await vi.advanceTimersByTimeAsync(0);
            expect(machineBash).toHaveBeenCalledTimes(1);

            // Past 15s freshness window -> refreshes
            await vi.advanceTimersByTimeAsync(11_000);
            gitSync.invalidateIfStale(sid, 15_000);
            await vi.advanceTimersByTimeAsync(0);
            expect(machineBash).toHaveBeenCalledTimes(2);
        });

        it('bulk-refreshes active and hibernated projects while skipping offline-only projects', async () => {
            mockMachineBashSuccess();
            mockState({
                sessions: {
                    'active-1': makeSession({ path: '/repo-active', active: true, hibernated: false }),
                    'hibernated-1': makeSession({ path: '/repo-hibernated', active: true, hibernated: true }),
                    'offline-1': makeSession({ path: '/repo-offline', active: false, hibernated: false }),
                },
            });

            gitSync.invalidateForSessions(['active-1', 'hibernated-1', 'offline-1']);
            await vi.advanceTimersByTimeAsync(0);

            expect(machineBash).toHaveBeenCalledTimes(2);
            const calledPaths = vi.mocked(machineBash).mock.calls.map((call) => call[2]);
            expect(calledPaths).toContain('/repo-active');
            expect(calledPaths).toContain('/repo-hibernated');
            expect(calledPaths).not.toContain('/repo-offline');
        });
    });

    // -----------------------------------------------------------------------
    // Trailing-edge debounce
    // -----------------------------------------------------------------------

    describe('trailing-edge debounce', () => {
        it('coalesces rapid invalidations into one deferred fetch', async () => {
            const sid = 'session-1';
            mockSessionFound(sid);
            mockMachineBashSuccess();

            // First invalidation triggers immediate fetch.
            gitSync.invalidate(sid);
            await vi.advanceTimersByTimeAsync(0);
            expect(machineBash).toHaveBeenCalledTimes(1);

            // Multiple invalidations within cooldown should schedule only one deferred timer.
            gitSync.invalidate(sid);
            gitSync.invalidate(sid);
            gitSync.invalidate(sid);
            // No new fetch yet — still in cooldown.
            expect(machineBash).toHaveBeenCalledTimes(1);

            // After cooldown expires, the deferred invalidation fires exactly once.
            await vi.advanceTimersByTimeAsync(3_100);
            expect(machineBash).toHaveBeenCalledTimes(2);
        });

        it('fires the deferred fetch after cooldown expires', async () => {
            const sid = 'session-1';
            mockSessionFound(sid);
            mockMachineBashSuccess();

            // Trigger + complete the first fetch.
            gitSync.invalidate(sid);
            await vi.advanceTimersByTimeAsync(0);
            expect(machineBash).toHaveBeenCalledTimes(1);

            // Invalidate during cooldown → deferred.
            gitSync.invalidate(sid);
            expect(machineBash).toHaveBeenCalledTimes(1);

            // Advance past cooldown.
            await vi.advanceTimersByTimeAsync(3_100);
            expect(machineBash).toHaveBeenCalledTimes(2);
        });
    });

    // -----------------------------------------------------------------------
    // Retry backoff
    // -----------------------------------------------------------------------

    describe('scheduleRetry', () => {
        it('preserves backoff counter across retries while machine stays online', async () => {
            const sid = 'session-1';
            mockSessionFound(sid);

            // Make every fetch fail so scheduleRetry fires.
            vi.mocked(machineBash).mockResolvedValue({
                success: false,
                exitCode: 1,
                stdout: '',
                stderr: 'connection reset',
            });

            gitSync.invalidate(sid);
            await vi.advanceTimersByTimeAsync(0);

            // 1st retry: 2.5s backoff
            await vi.advanceTimersByTimeAsync(2_600);
            expect(machineBash).toHaveBeenCalledTimes(2);

            // 2nd retry: 5s backoff (exponential, not reset to 2.5s)
            await vi.advanceTimersByTimeAsync(2_600);
            expect(machineBash).toHaveBeenCalledTimes(2); // not yet
            await vi.advanceTimersByTimeAsync(2_600);
            expect(machineBash).toHaveBeenCalledTimes(3);
        });
    });

    // -----------------------------------------------------------------------
    // stop() with multiple sessions
    // -----------------------------------------------------------------------

    describe('stop()', () => {
        it('does not drop deferred invalidation when other sessions remain', async () => {
            const sid1 = 'session-1';
            const sid2 = 'session-2';

            // Both sessions belong to the same project.
            const session = makeSession();
            mockState({
                sessions: { [sid1]: session, [sid2]: session },
            });
            mockMachineBashSuccess();

            // Register both sessions and trigger an initial fetch.
            gitSync.getSync(sid1);
            gitSync.getSync(sid2);
            gitSync.invalidate(sid1);
            await vi.advanceTimersByTimeAsync(0);
            expect(machineBash).toHaveBeenCalledTimes(1);

            // Schedule a deferred invalidation (within cooldown).
            gitSync.invalidate(sid2);
            expect(machineBash).toHaveBeenCalledTimes(1);

            // Stop one session — deferred timer must survive.
            gitSync.stop(sid1);

            // After cooldown, the deferred fetch should still fire.
            await vi.advanceTimersByTimeAsync(3_100);
            expect(machineBash).toHaveBeenCalledTimes(2);
        });

        it('clears deferred invalidation when the last session is removed', async () => {
            const sid = 'session-1';
            mockSessionFound(sid);
            mockMachineBashSuccess();

            // Initial fetch.
            gitSync.invalidate(sid);
            await vi.advanceTimersByTimeAsync(0);
            expect(machineBash).toHaveBeenCalledTimes(1);

            // Schedule a deferred invalidation.
            gitSync.invalidate(sid);

            // Stop the only session — deferred timer should be cleared.
            gitSync.stop(sid);

            // After cooldown, no fetch should fire.
            await vi.advanceTimersByTimeAsync(3_100);
            expect(machineBash).toHaveBeenCalledTimes(1);
        });
    });
});
