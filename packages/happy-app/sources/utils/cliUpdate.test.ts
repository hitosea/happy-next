import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Machine } from '@/sync/storageTypes';

const mockState = vi.hoisted(() => ({
    machines: {} as Record<string, Machine>,
    listeners: new Set<() => void>(),
    updateCli: vi.fn(),
}));

vi.mock('@/sync/storage', () => ({
    storage: {
        getState: () => ({ machines: mockState.machines }),
        subscribe: (listener: () => void) => {
            mockState.listeners.add(listener);
            return () => mockState.listeners.delete(listener);
        },
    },
}));
vi.mock('@/sync/ops', () => ({
    machineCheckCliUpdate: vi.fn(),
    machineUpdateCli: (...args: unknown[]) => mockState.updateCli(...args),
}));
vi.mock('@/text', () => ({ t: (key: string) => key }));

import {
    clearLocalQueuedCliUpdate,
    enqueueLocalCliUpdate,
    getEffectiveMachineCliUpdate,
    getLocalQueuedCliUpdate,
    getMachineCliUpdate,
    getMachineUpdates,
    getSessionCliUpgrade,
    resolveCliUpdateModalView,
    setMachineLocalAgentActivity,
} from './cliUpdate';

function setMachine(m: Machine) {
    mockState.machines[m.id] = m;
    for (const listener of [...mockState.listeners]) listener();
}

function machine(running: string, cliUpdate: Record<string, unknown> | undefined, active = true, agentClis?: Record<string, unknown>[]): Machine {
    return {
        id: 'm1',
        active,
        metadata: { happyCliVersion: running },
        daemonState: { status: 'running', cliUpdate, agentClis },
    } as unknown as Machine;
}

describe('getMachineCliUpdate', () => {
    it('offers a newer published version', () => {
        expect(getMachineCliUpdate(machine('0.12.0', { state: 'idle', latestVersion: '0.13.0' }))).toEqual({ state: 'available', version: '0.13.0' });
        expect(getMachineCliUpdate(machine('0.13.0', { state: 'idle', latestVersion: '0.13.0' }))).toEqual({ state: 'none' });
    });

    it('reads what 0.12 daemons report the same way', () => {
        expect(getMachineCliUpdate(machine('0.12.0', { state: 'available', waitingFor: 'sessions', latestVersion: '0.13.0' }))).toEqual({ state: 'available', version: '0.13.0' });
        expect(getMachineCliUpdate(machine('0.12.0', { state: 'up-to-date', latestVersion: '0.12.0' }))).toEqual({ state: 'none' });
    });

    it('keeps an install shown while the daemon restarts offline, and drops it once the new version runs', () => {
        expect(getMachineCliUpdate(machine('0.12.0', { state: 'installing', targetVersion: '0.13.0' }, false))).toEqual({ state: 'installing', version: '0.13.0' });
        expect(getMachineCliUpdate(machine('0.13.0', { state: 'installing', targetVersion: '0.13.0' }))).toEqual({ state: 'none' });
    });

    it('reports a queued Happy CLI update only while the machine is online', () => {
        expect(getMachineCliUpdate(machine('0.12.0', { state: 'queued', targetVersion: '0.13.0' }))).toEqual({ state: 'queued', version: '0.13.0' });
        expect(getMachineCliUpdate(machine('0.12.0', { state: 'queued', targetVersion: '0.13.0' }, false))).toEqual({ state: 'none' });
        expect(getMachineCliUpdate(machine('0.13.0', { state: 'queued', targetVersion: '0.13.0' }))).toEqual({ state: 'none' });
    });

    it('reports a failed install with its error, only while the machine is online', () => {
        const failed = { state: 'failed', targetVersion: '0.13.0', error: 'EACCES' };
        expect(getMachineCliUpdate(machine('0.12.0', failed))).toEqual({ state: 'failed', version: '0.13.0', error: 'EACCES' });
        expect(getMachineCliUpdate(machine('0.12.0', failed, false))).toEqual({ state: 'none' });
    });

    it('says nothing for daemons that report no update state', () => {
        expect(getMachineCliUpdate(machine('0.11.0', undefined))).toEqual({ state: 'none' });
        expect(getMachineCliUpdate(null)).toEqual({ state: 'none' });
    });
});

describe('getSessionCliUpgrade', () => {
    const liveSession = (version: string | undefined, overrides?: { active?: boolean; hibernated?: boolean }) => ({
        active: overrides?.active ?? true,
        hibernated: overrides?.hibernated ?? false,
        metadata: version !== undefined ? { version } : null,
    }) as Parameters<typeof getSessionCliUpgrade>[0];

    it('is the daemon version when it is newer than a live session', () => {
        expect(getSessionCliUpgrade(liveSession('0.12.0'), machine('0.13.0', undefined))).toBe('0.13.0');
        expect(getSessionCliUpgrade(liveSession('0.13.0'), machine('0.13.0', undefined))).toBeNull();
        expect(getSessionCliUpgrade(liveSession(undefined), machine('0.13.0', undefined))).toBeNull();
    });

    it('returns null for hibernated, inactive, or missing sessions', () => {
        expect(getSessionCliUpgrade(liveSession('0.12.0', { hibernated: true }), machine('0.13.0', undefined))).toBeNull();
        expect(getSessionCliUpgrade(liveSession('0.12.0', { active: false }), machine('0.13.0', undefined))).toBeNull();
        expect(getSessionCliUpgrade(null, machine('0.13.0', undefined))).toBeNull();
    });
});

describe('getMachineUpdates', () => {
    const upToDate = { state: 'idle', latestVersion: '0.13.0' };

    it('offers an agent CLI with a newer version that the daemon or a command can install', () => {
        const updates = getMachineUpdates(machine('0.13.0', upToDate, true, [
            { agent: 'codex', version: '0.167.1', latestVersion: '0.172.0', updatable: true, state: 'idle' },
            { agent: 'gemini', version: '0.71.0', latestVersion: '0.71.1', updatable: false, manualCommand: 'sudo npm install -g @google/gemini-cli@latest', state: 'idle' },
            { agent: 'qoder', version: '1.1.97', latestVersion: '1.1.97', updatable: true, state: 'idle' },
            { agent: 'claude', version: '2.1.300', latestVersion: '2.1.332', updatable: false, state: 'idle' },
        ]));
        expect(updates.state).toBe('available');
        expect(updates.agents).toEqual([
            { agent: 'codex', state: 'available', version: '0.172.0' },
            { agent: 'gemini', state: 'available', version: '0.71.1' },
        ]);
    });

    it('shows the most pressing state of the CLI and the agent CLIs', () => {
        const agents = [
            { agent: 'codex', state: 'installing' },
            { agent: 'qoder', state: 'failed', error: 'timeout' },
        ];
        expect(getMachineUpdates(machine('0.12.0', upToDate, true, agents)).state).toBe('failed');
        expect(getMachineUpdates(machine('0.12.0', upToDate, true, agents.slice(0, 1))).state).toBe('installing');
        expect(getMachineUpdates(machine('0.12.0', upToDate, true, [])).state).toBe('available');
        expect(getMachineUpdates(machine('0.13.0', upToDate, true, [])).state).toBe('none');
    });

    it('treats queued agent CLI updates as in-progress alongside installing ones', () => {
        const updates = getMachineUpdates(machine('0.13.0', upToDate, true, [
            { agent: 'codex', state: 'installing' },
            { agent: 'gemini', state: 'queued' },
        ]));
        expect(updates.state).toBe('installing');
        expect(updates.agents).toEqual([
            { agent: 'codex', state: 'installing' },
            { agent: 'gemini', state: 'installing' },
        ]);
    });

    it('treats a queued Happy CLI update as in-progress in getMachineUpdates', () => {
        const updates = getMachineUpdates(machine('0.12.0', { state: 'queued', targetVersion: '0.13.0' }, true, [
            { agent: 'codex', state: 'installing' },
        ]));
        expect(updates.state).toBe('installing');
        expect(updates.cli).toEqual({ state: 'queued', version: '0.13.0' });
    });

    it('ignores the agent CLIs of an offline machine and agents the app does not know', () => {
        const agents = [{ agent: 'codex', state: 'failed', error: 'x' }, { agent: 'opencode', version: '1.0.0', latestVersion: '2.0.0', updatable: true, state: 'idle' }];
        expect(getMachineUpdates(machine('0.13.0', upToDate, false, agents)).agents).toEqual([]);
        expect(getMachineUpdates(machine('0.13.0', upToDate, true, agents.slice(1))).agents).toEqual([]);
    });
});

describe('resolveCliUpdateModalView', () => {
    it('holds installing after started before daemonState catches up, avoiding a flash back to available', () => {
        expect(resolveCliUpdateModalView({
            updateState: 'available',
            running: '0.12.0',
            startedVersion: '0.13.0',
            startedFromFailed: false,
            sawInstalling: false,
        })).toBe('installing');
    });

    it('switches to failed immediately if a fresh start fails without an installing broadcast', () => {
        expect(resolveCliUpdateModalView({
            updateState: 'failed',
            running: '0.12.0',
            startedVersion: '0.13.0',
            startedFromFailed: false,
            sawInstalling: false,
        })).toBe('failed');
    });

    it('hides an earlier failure during retry until the new install has been observed installing', () => {
        expect(resolveCliUpdateModalView({
            updateState: 'failed',
            running: '0.12.0',
            startedVersion: '0.13.0',
            startedFromFailed: true,
            sawInstalling: false,
        })).toBe('installing');

        expect(resolveCliUpdateModalView({
            updateState: 'failed',
            running: '0.12.0',
            startedVersion: '0.13.0',
            startedFromFailed: true,
            sawInstalling: true,
        })).toBe('failed');
    });

    it('shows queued when startedVersion is set and updateState is queued', () => {
        expect(resolveCliUpdateModalView({
            updateState: 'queued',
            running: '0.12.0',
            startedVersion: '0.13.0',
            startedFromFailed: false,
            sawInstalling: true,
        })).toBe('queued');
    });

    it('shows success once the daemon runs the started version', () => {
        expect(resolveCliUpdateModalView({
            updateState: 'none',
            running: '0.13.0',
            startedVersion: '0.13.0',
            startedFromFailed: false,
            sawInstalling: true,
        })).toBe('success');
    });
});

describe('getEffectiveMachineCliUpdate', () => {
    it('overlays a client-side queued fallback onto available/failed states while online', () => {
        expect(getEffectiveMachineCliUpdate(machine('0.12.0', { state: 'idle', latestVersion: '0.13.0' }), '0.13.0')).toEqual({
            state: 'queued',
            version: '0.13.0',
        });
        expect(getEffectiveMachineCliUpdate(machine('0.12.0', { state: 'installing', targetVersion: '0.13.0' }), '0.13.0')).toEqual({
            state: 'installing',
            version: '0.13.0',
        });
        expect(getEffectiveMachineCliUpdate(machine('0.12.0', { state: 'idle', latestVersion: '0.13.0' }, false), '0.13.0')).toEqual({
            state: 'none',
        });
    });
});

describe('enqueueLocalCliUpdate', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        mockState.machines = {};
        mockState.listeners.clear();
        mockState.updateCli.mockReset();
        setMachineLocalAgentActivity('m1', false);
        clearLocalQueuedCliUpdate('m1');
    });

    afterEach(() => {
        clearLocalQueuedCliUpdate('m1');
        setMachineLocalAgentActivity('m1', false);
        vi.useRealTimers();
    });

    it('waits until active agent CLI updates finish, then dispatches machineUpdateCli', async () => {
        mockState.updateCli.mockResolvedValue({ status: 'started', latestVersion: '0.13.0' });
        const onStarted = vi.fn();

        setMachine(machine('0.12.0', { state: 'idle', latestVersion: '0.13.0' }, true, [
            { agent: 'codex', state: 'installing', version: '1.0.0', latestVersion: '1.1.0', updatable: true },
        ]));

        enqueueLocalCliUpdate('m1', '0.13.0', { onStarted });
        expect(getLocalQueuedCliUpdate('m1')).toBe('0.13.0');
        expect(mockState.updateCli).not.toHaveBeenCalled();

        // Agent CLI finishes
        setMachine(machine('0.12.0', { state: 'idle', latestVersion: '0.13.0' }, true, [
            { agent: 'codex', state: 'idle', version: '1.1.0', latestVersion: '1.1.0', updatable: true },
        ]));
        await Promise.resolve();
        await Promise.resolve();

        expect(mockState.updateCli).toHaveBeenCalledTimes(1);
        expect(mockState.updateCli).toHaveBeenCalledWith('m1');
        expect(onStarted).toHaveBeenCalledWith('0.13.0');
        expect(getLocalQueuedCliUpdate('m1')).toBeNull();
    });

    it('also waits for local client-side agent CLI queue activity before dispatching', async () => {
        mockState.updateCli.mockResolvedValue({ status: 'started', latestVersion: '0.13.0' });
        setMachine(machine('0.12.0', { state: 'idle', latestVersion: '0.13.0' }, true, [
            { agent: 'codex', state: 'idle', version: '1.0.0', latestVersion: '1.1.0', updatable: true },
        ]));
        setMachineLocalAgentActivity('m1', true);

        enqueueLocalCliUpdate('m1', '0.13.0');
        expect(mockState.updateCli).not.toHaveBeenCalled();

        setMachineLocalAgentActivity('m1', false);
        await Promise.resolve();
        await Promise.resolve();

        expect(mockState.updateCli).toHaveBeenCalledTimes(1);
        expect(getLocalQueuedCliUpdate('m1')).toBeNull();
    });

    it('clears the local queue immediately if the machine goes offline', () => {
        setMachine(machine('0.12.0', { state: 'idle', latestVersion: '0.13.0' }, true, [
            { agent: 'codex', state: 'installing' },
        ]));
        enqueueLocalCliUpdate('m1', '0.13.0');
        expect(getLocalQueuedCliUpdate('m1')).toBe('0.13.0');

        setMachine(machine('0.12.0', { state: 'idle', latestVersion: '0.13.0' }, false, []));
        expect(getLocalQueuedCliUpdate('m1')).toBeNull();
        expect(mockState.updateCli).not.toHaveBeenCalled();
    });
});
