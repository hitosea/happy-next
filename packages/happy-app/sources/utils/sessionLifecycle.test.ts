import { describe, expect, it } from 'vitest';
import { MetadataSchema, type Session } from '@/sync/storageTypes';
import { canArchiveSession, canEditSession, canForkSession, canHibernateSession, DISCONNECTED_SESSION_MAX_AGE_MS, isSessionArchived, isSessionDisconnected, shouldArchiveAfterResume } from './sessionLifecycle';

function session(flavor: string, lifecycleState?: string): Session {
    return {
        active: true,
        metadata: MetadataSchema.parse({ path: '/project', host: 'host', machineId: 'm1', flavor, lifecycleState }),
    } as Session;
}

describe('session lifecycle permissions', () => {
    const agentIds = { claude: { claudeSessionId: 'c1' }, codex: { codexSessionId: 'x1' }, gemini: {}, qoder: { qoderSessionId: 'q1' } };
    function forkable(flavor: keyof typeof agentIds, lifecycleState?: string): Session {
        const current = session(flavor, lifecycleState);
        current.metadata = { ...current.metadata!, ...agentIds[flavor] };
        return current;
    }

    it.each(Object.keys(agentIds) as (keyof typeof agentIds)[])('allows %s forks whether offline or archived', flavor => {
        for (const active of [true, false]) {
            for (const state of [undefined, 'running', 'archived']) {
                expect(canForkSession({ ...forkable(flavor, state), active })).toBe(true);
            }
        }
    });

    it.each(['claude', 'codex', 'qoder'] as const)('rejects a %s session without the agent session ID', flavor => {
        expect(canForkSession(session(flavor, 'archived'))).toBe(false);
    });

    it('rejects shared sessions, sessions without a machine or path, and removed sessions', () => {
        expect(canForkSession({ ...forkable('claude'), accessLevel: 'edit' })).toBe(false);
        expect(canForkSession({ ...forkable('claude'), metadata: { ...forkable('claude').metadata!, machineId: undefined } })).toBe(false);
        expect(canForkSession({ ...forkable('claude'), metadata: { ...forkable('claude').metadata!, path: '' } })).toBe(false);
        expect(canForkSession(undefined)).toBe(false);
    });
    it.each(['claude', 'codex', 'gemini'])('keeps offline %s input and queue management available', flavor => {
        const current = session(flavor, 'running');
        expect(canEditSession(current)).toBe(true);
        current.active = false;
        expect(canEditSession(current)).toBe(true);
        current.metadata = MetadataSchema.parse({ ...current.metadata, lifecycleState: 'archived' });
        expect(canEditSession(current)).toBe(false);
        current.metadata = MetadataSchema.parse({ ...current.metadata, lifecycleState: 'running' });
        expect(canEditSession(current)).toBe(true);
        current.active = true;
        expect(canEditSession(current)).toBe(true);
    });

    it('preserves lifecycle fields when parsing metadata', () => {
        const lifecycle = { lifecycleState: 'archived', lifecycleStateSince: 123, archivedBy: 'cli', archiveReason: 'User terminated' };
        expect(MetadataSchema.parse({ path: '/project', host: 'host', ...lifecycle })).toMatchObject(lifecycle);
    });

    it('does not infer archival for legacy or missing metadata', () => {
        const current = session('codex');
        current.active = false;
        expect(canEditSession(current)).toBe(true);
        current.metadata = null;
        expect(canEditSession(current)).toBe(true);
    });

    it('keeps explicit archives read-only even before the activity update arrives', () => {
        expect(canEditSession(session('codex', 'archived'))).toBe(false);
    });

    it.each([true, false])('respects view-only access when active is %s', active => {
        expect(canEditSession({ ...session('claude', 'running'), active, accessLevel: 'view' })).toBe(false);
    });

    it.each(['claude', 'codex', 'gemini'])('offers archive for stopped %s sessions until explicitly archived', flavor => {
        const current = session(flavor);
        expect(canArchiveSession(current, true)).toBe(true);
        expect(canArchiveSession(current, false)).toBe(false);
        current.active = false;
        expect(canArchiveSession(current, false)).toBe(true);
        expect(canArchiveSession({ ...current, accessLevel: 'admin' }, false)).toBe(false);
        current.metadata = { ...current.metadata!, machineId: undefined };
        expect(canArchiveSession(current, false)).toBe(false);
    });

    it.each(['claude', 'codex', 'gemini'])('does not offer archive again for archived %s sessions', flavor => {
        for (const active of [true, false]) {
            for (const isConnected of [true, false]) {
                expect(canArchiveSession({ ...session(flavor, 'archived'), active }, isConnected)).toBe(false);
            }
        }
    });
});

describe('isSessionDisconnected', () => {
    const now = 1_000_000_000_000;
    function stopped(lifecycleState?: string, activeAt = now - 60_000): Session {
        return { ...session('claude', lifecycleState), active: false, activeAt };
    }

    it('keeps sessions that stopped without being archived', () => {
        expect(isSessionDisconnected(stopped('running'), now)).toBe(true);
        expect(isSessionDisconnected(stopped(), now)).toBe(true);
    });

    it('drops live, archived and machineless sessions', () => {
        expect(isSessionDisconnected({ ...stopped('running'), active: true }, now)).toBe(false);
        expect(isSessionDisconnected(stopped('archived'), now)).toBe(false);
        expect(isSessionDisconnected({ ...stopped('running'), subsessionStatus: 'archived' }, now)).toBe(false);
        const machineless = stopped('running');
        machineless.metadata = { ...machineless.metadata!, machineId: undefined };
        expect(isSessionDisconnected(machineless, now)).toBe(false);
    });

    it('treats server-side subsessionStatus=archived as archived across lifecycle checks', () => {
        const archivedSub: Session = { ...stopped('running'), subsessionStatus: 'archived' };
        expect(isSessionArchived(archivedSub)).toBe(true);
        expect(canEditSession(archivedSub)).toBe(false);
        expect(canArchiveSession(archivedSub, false)).toBe(false);
        expect(canArchiveSession(archivedSub, true)).toBe(false);
        expect(shouldArchiveAfterResume(archivedSub)).toBe(false);
    });

    it('drops leftovers older than the cutoff', () => {
        expect(isSessionDisconnected(stopped('running', now - DISCONNECTED_SESSION_MAX_AGE_MS), now)).toBe(true);
        expect(isSessionDisconnected(stopped('running', now - DISCONNECTED_SESSION_MAX_AGE_MS - 1), now)).toBe(false);
    });
});

describe('shouldArchiveAfterResume', () => {
    it('archives a stopped original that is not archived yet', () => {
        expect(shouldArchiveAfterResume({ ...session('claude', 'running'), active: false })).toBe(true);
        expect(shouldArchiveAfterResume({ ...session('codex'), active: false })).toBe(true);
    });

    it('leaves a live original, which was copied, and an archived one', () => {
        expect(shouldArchiveAfterResume({ ...session('claude', 'running'), active: true })).toBe(false);
        expect(shouldArchiveAfterResume({ ...session('claude', 'archived'), active: false })).toBe(false);
    });
});

describe('canHibernateSession', () => {
    function daemonSession(overrides: Partial<Session> = {}, metaOverrides: Record<string, unknown> = {}): Session {
        return {
            active: true,
            hibernated: false,
            metadata: MetadataSchema.parse({
                path: '/project',
                host: 'host',
                machineId: 'm1',
                flavor: 'claude',
                startedBy: 'daemon',
                startedFromDaemon: true,
                ...metaOverrides,
            }),
            ...overrides,
        } as Session;
    }

    it('allows live connected daemon-spawned and legacy-metadata owner sessions', () => {
        expect(canHibernateSession(daemonSession(), true)).toBe(true);
        expect(canHibernateSession(daemonSession({}, { startedBy: undefined, startedFromDaemon: true }), true)).toBe(true);
        expect(canHibernateSession(daemonSession({}, { startedBy: 'daemon', startedFromDaemon: undefined }), true)).toBe(true);
        expect(canHibernateSession(daemonSession({}, { startedBy: undefined, startedFromDaemon: undefined }), true)).toBe(true);
    });

    it('rejects terminal-started, hibernated, offline, disconnected, archived, shared, or machineless sessions', () => {
        expect(canHibernateSession(daemonSession({}, { startedBy: 'terminal', startedFromDaemon: false }), true)).toBe(false);
        expect(canHibernateSession(daemonSession({}, { startedBy: 'terminal', startedFromDaemon: undefined }), true)).toBe(false);
        expect(canHibernateSession(daemonSession({}, { startedBy: undefined, startedFromDaemon: false }), true)).toBe(false);
        expect(canHibernateSession(daemonSession({ hibernated: true }), true)).toBe(false);
        expect(canHibernateSession(daemonSession({ active: false }), true)).toBe(false);
        expect(canHibernateSession(daemonSession(), false)).toBe(false);
        expect(canHibernateSession(daemonSession({}, { lifecycleState: 'archived' }), true)).toBe(false);
        expect(canHibernateSession(daemonSession({ subsessionStatus: 'archived' }), true)).toBe(false);
        expect(canHibernateSession(daemonSession({ accessLevel: 'admin' }), true)).toBe(false);
        expect(canHibernateSession(daemonSession({}, { machineId: undefined }), true)).toBe(false);
        expect(canHibernateSession(undefined, true)).toBe(false);
    });
});
