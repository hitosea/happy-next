import { describe, expect, it, vi } from 'vitest';
import type { AgentCliStatus, CliUpdateStatus } from '@/api/types';
import { createAutoUpdateCoordinator } from './autoUpdateCoordinator';
import type { MachineActivity } from './cliUpdater';

vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn() } }));

describe('createAutoUpdateCoordinator', () => {
    const setup = (initialEnabled = true) => {
        let activity: MachineActivity = { sessions: 0, terminals: 0, executions: 0 };
        const checkAgentClis = vi.fn(async () => [] as AgentCliStatus[]);
        const checkHappyCli = vi.fn(async () => ({ latestVersion: '0.13.0' as string | null }));
        const updateAgentCli = vi.fn(async (_agent?: string) => ({ status: 'started' as const }));
        const updateHappyCli = vi.fn(async (_opts?: { requireIdle?: boolean }) => ({ status: 'started' as const, latestVersion: '0.13.0' }));

        const coordinator = createAutoUpdateCoordinator({
            initialEnabled,
            currentCliVersion: '0.12.0',
            getActivity: () => activity,
            checkAgentClis,
            checkHappyCli,
            updateAgentCli,
            updateHappyCli,
        });

        return {
            coordinator,
            setActivity: (next: MachineActivity) => { activity = next; },
            checkAgentClis,
            checkHappyCli,
            updateAgentCli,
            updateHappyCli,
        };
    };

    const flush = async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
    };

    it('does nothing while disabled', async () => {
        const { coordinator, updateAgentCli, updateHappyCli } = setup(false);
        coordinator.onAgentStatuses([
            { agent: 'claude', version: '1.0.0', latestVersion: '1.1.0', updatable: true, state: 'idle' },
        ]);
        coordinator.onHappyStatus({ state: 'idle', latestVersion: '0.13.0' });
        await flush();

        expect(updateAgentCli).not.toHaveBeenCalled();
        expect(updateHappyCli).not.toHaveBeenCalled();
    });

    it('auto-updates eligible agent CLIs and skips manual-only ones', async () => {
        const { coordinator, updateAgentCli } = setup(true);
        coordinator.onAgentStatuses([
            { agent: 'claude', version: '1.0.0', latestVersion: '1.1.0', updatable: true, state: 'idle' },
            { agent: 'codex', version: '1.0.0', latestVersion: '1.2.0', updatable: false, manualCommand: 'sudo npm i -g @openai/codex', state: 'idle' },
            { agent: 'gemini', version: '2.0.0', latestVersion: '2.0.0', updatable: true, state: 'idle' },
        ]);
        await flush();

        expect(updateAgentCli).toHaveBeenCalledTimes(1);
        expect(updateAgentCli).toHaveBeenCalledWith('claude');
    });

    it('updates Happy CLI when idle (even with running sessions), and defers when terminals or executions are active', async () => {
        const { coordinator, setActivity, updateHappyCli } = setup(true);

        setActivity({ sessions: 2, terminals: 1, executions: 0 });
        coordinator.onHappyStatus({ state: 'idle', latestVersion: '0.13.0' });
        await flush();

        expect(updateHappyCli).not.toHaveBeenCalled();
        expect(coordinator.hasPendingHappyUpdate()).toBe(true);

        setActivity({ sessions: 2, terminals: 0, executions: 1 });
        await coordinator.evaluate();
        expect(updateHappyCli).not.toHaveBeenCalled();

        setActivity({ sessions: 2, terminals: 0, executions: 0 });
        await coordinator.evaluate();
        expect(updateHappyCli).toHaveBeenCalledTimes(1);
        expect(updateHappyCli).toHaveBeenCalledWith({ requireIdle: true });
    });

    it('updates agent CLIs before Happy CLI', async () => {
        const order: string[] = [];
        const { coordinator, updateAgentCli, updateHappyCli } = setup(false);
        updateAgentCli.mockImplementation(async (agent?: string) => {
            order.push(`agent:${agent}`);
            return { status: 'started' };
        });
        updateHappyCli.mockImplementation(async () => {
            order.push('happy');
            return { status: 'started', latestVersion: '0.13.0' };
        });

        coordinator.onAgentStatuses([
            { agent: 'claude', version: '1.0.0', latestVersion: '1.1.0', updatable: true, state: 'idle' },
        ]);
        coordinator.onHappyStatus({ state: 'idle', latestVersion: '0.13.0' });

        coordinator.setEnabled(true);
        await flush();

        expect(order).toEqual(['agent:claude', 'happy']);
    });

    it('does not retry a failed version until a newer version arrives or auto-update is re-enabled', async () => {
        const { coordinator, updateAgentCli, updateHappyCli } = setup(true);

        // Agent failure flow
        coordinator.onAgentStatuses([
            { agent: 'claude', version: '1.0.0', latestVersion: '1.1.0', updatable: true, state: 'installing' },
        ]);
        coordinator.onAgentStatuses([
            { agent: 'claude', version: '1.0.0', latestVersion: '1.1.0', updatable: true, state: 'failed', error: 'boom' },
        ]);
        await flush();
        expect(updateAgentCli).not.toHaveBeenCalled();

        // Repeated check with same version stays skipped
        await coordinator.evaluate();
        expect(updateAgentCli).not.toHaveBeenCalled();

        // Newer version 1.2.0 triggers a retry
        coordinator.onAgentStatuses([
            { agent: 'claude', version: '1.0.0', latestVersion: '1.2.0', updatable: true, state: 'failed', error: 'boom' },
        ]);
        await flush();
        expect(updateAgentCli).toHaveBeenCalledTimes(1);
        expect(updateAgentCli).toHaveBeenCalledWith('claude');

        // Happy CLI failure flow
        coordinator.onHappyStatus({ state: 'installing', latestVersion: '0.13.0', targetVersion: '0.13.0' });
        coordinator.onHappyStatus({ state: 'failed', latestVersion: '0.13.0', targetVersion: '0.13.0', error: 'EACCES' });
        await flush();
        expect(updateHappyCli).not.toHaveBeenCalled();
        expect(coordinator.hasPendingHappyUpdate()).toBe(false);

        // Toggling off and back on resets failed tracking and retries
        coordinator.setEnabled(false);
        coordinator.setEnabled(true);
        await flush();
        expect(updateHappyCli).toHaveBeenCalledTimes(1);
    });

    it('stops retrying Happy CLI when daemon reports unsupported until re-enabled', async () => {
        const { coordinator, updateHappyCli } = setup(true);
        updateHappyCli.mockResolvedValue({ status: 'unsupported', reason: 'not-global' } as any);

        coordinator.onHappyStatus({ state: 'idle', latestVersion: '0.13.0' } as CliUpdateStatus);
        await flush();
        expect(updateHappyCli).toHaveBeenCalledTimes(1);
        expect(coordinator.hasPendingHappyUpdate()).toBe(false);

        await coordinator.evaluate();
        expect(updateHappyCli).toHaveBeenCalledTimes(1);

        // Re-enabling clears unsupported cache
        coordinator.setEnabled(false);
        coordinator.setEnabled(true);
        await flush();
        expect(updateHappyCli).toHaveBeenCalledTimes(2);
    });

    it('does not loop when an agent updater exits 0 without advancing the installed version', async () => {
        const { coordinator, updateAgentCli } = setup(true);

        coordinator.onAgentStatuses([
            { agent: 'qoder', version: '1.2.3', latestVersion: '1.2.4', updatable: true, state: 'idle' },
        ]);
        await flush();
        expect(updateAgentCli).toHaveBeenCalledTimes(1);

        // Simulated silent exit-0 updater: state returns to idle with version still 1.2.3
        coordinator.onAgentStatuses([
            { agent: 'qoder', version: '1.2.3', latestVersion: '1.2.4', updatable: true, state: 'installing' },
        ]);
        coordinator.onAgentStatuses([
            { agent: 'qoder', version: '1.2.3', latestVersion: '1.2.4', updatable: true, state: 'idle' },
        ]);
        await flush();
        await coordinator.evaluate();
        expect(updateAgentCli).toHaveBeenCalledTimes(1);

        // Even if a transient network glitch hides latestVersion, re-discovering 1.2.4 does not re-trigger
        coordinator.onAgentStatuses([
            { agent: 'qoder', version: '1.2.3', updatable: true, state: 'idle' },
        ]);
        coordinator.onAgentStatuses([
            { agent: 'qoder', version: '1.2.3', latestVersion: '1.2.4', updatable: true, state: 'idle' },
        ]);
        await flush();
        expect(updateAgentCli).toHaveBeenCalledTimes(1);

        // A newer release 1.2.5 triggers a fresh attempt
        coordinator.onAgentStatuses([
            { agent: 'qoder', version: '1.2.3', latestVersion: '1.2.5', updatable: true, state: 'idle' },
        ]);
        await flush();
        expect(updateAgentCli).toHaveBeenCalledTimes(2);
    });

    it('remembers a failed agent target version even when offline inspect omits latestVersion', async () => {
        const { coordinator, updateAgentCli } = setup(true);

        coordinator.onAgentStatuses([
            { agent: 'claude', version: '1.0.0', latestVersion: '1.1.0', updatable: true, state: 'installing' },
        ]);
        // Network dropped during post-failure inspect -> latestVersion is omitted
        coordinator.onAgentStatuses([
            { agent: 'claude', version: '1.0.0', updatable: true, state: 'failed', error: 'network error' },
        ]);
        await flush();
        expect(updateAgentCli).not.toHaveBeenCalled();

        // Network recovers and reports latestVersion 1.1.0 again -> must NOT retry 1.1.0
        coordinator.onAgentStatuses([
            { agent: 'claude', version: '1.0.0', latestVersion: '1.1.0', updatable: true, state: 'failed', error: 'network error' },
        ]);
        await flush();
        expect(updateAgentCli).not.toHaveBeenCalled();
    });

    it('applies cooldown when updateAgentCli or updateHappyCli throws or reports non-activity busy', async () => {
        const { coordinator, updateAgentCli, updateHappyCli } = setup(true);
        updateAgentCli.mockRejectedValueOnce(new Error('transient error'));
        updateHappyCli.mockResolvedValueOnce({ status: 'busy' } as any);

        coordinator.onAgentStatuses([
            { agent: 'codex', version: '0.1.0', latestVersion: '0.2.0', updatable: true, state: 'idle' },
        ]);
        coordinator.onHappyStatus({ state: 'idle', latestVersion: '0.13.0' });
        await flush();

        expect(updateAgentCli).toHaveBeenCalledTimes(1);
        expect(updateHappyCli).toHaveBeenCalledTimes(1);
        expect(coordinator.hasPendingHappyUpdate()).toBe(false);

        // Immediate re-evaluation stays cooled down
        await coordinator.evaluate();
        expect(updateAgentCli).toHaveBeenCalledTimes(1);
        expect(updateHappyCli).toHaveBeenCalledTimes(1);

        // Re-enabling clears cooldowns
        coordinator.setEnabled(false);
        coordinator.setEnabled(true);
        await flush();
        expect(updateAgentCli).toHaveBeenCalledTimes(2);
        expect(updateHappyCli).toHaveBeenCalledTimes(2);
    });
});
