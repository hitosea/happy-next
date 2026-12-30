/**
 * What the app shows about a machine's CLI update, derived from what its daemon reports in
 * `daemonState.cliUpdate` (happy-cli/src/daemon/cliUpdater.ts). Only the daemon looks the latest
 * version up, through the machine's own registry; the app compares it with the version the
 * daemon runs. 0.12 daemons report other states (available, up-to-date, ...) with the same
 * `latestVersion`, so they are read the same way.
 *
 * The agent CLIs installed on the machine report theirs in `daemonState.agentClis`
 * (happy-cli/src/daemon/agentCliUpdater.ts). The indicators beside the session list's "+", in the
 * machine switcher and in settings show both at once (`getMachineUpdates`).
 */
import type { AgentCliStatus, Machine, Session } from '@/sync/storageTypes';
import { isAgentChoice, type AgentChoice } from '@/utils/agentChoice';
import { storage } from '@/sync/storage';
import { machineCheckCliUpdate, machineUpdateCli } from '@/sync/ops';
import { compareVersions } from '@/utils/versionUtils';

export type MachineCliUpdate =
    | { state: 'none' }
    | { state: 'available'; version: string }
    | { state: 'queued'; version: string }
    | { state: 'installing'; version: string }
    | { state: 'failed'; version: string; error: string };

const NONE: MachineCliUpdate = { state: 'none' };

/** An agent CLI's update: a newer version, an install running, or one that failed. */
export type AgentCliUpdate =
    | { agent: AgentChoice; state: 'available'; version: string }
    | { agent: AgentChoice; state: 'installing' }
    | { agent: AgentChoice; state: 'failed'; error: string };

/**
 * A machine's updates as one indicator: the most pressing state of the CLI's and the agent CLIs'
 * (a failure, then an install running, then a newer version), with each of them.
 */
export type MachineUpdates = {
    state: 'none' | 'available' | 'installing' | 'failed';
    cli: MachineCliUpdate;
    agents: AgentCliUpdate[];
};

/** Whether an agent CLI has a newer version that can be installed, by the daemon or by hand. */
export function agentCliHasUpdate(cli: AgentCliStatus): boolean {
    return !!cli.version && !!cli.latestVersion && compareVersions(cli.latestVersion, cli.version) > 0
        && (!!cli.updatable || !!cli.manualCommand);
}

// How old the daemon's last lookup may be when the app asks for one in passing
export const CLI_UPDATE_CHECK_MAX_AGE_MS = 10 * 60_000;
// The app asks a machine at most this often in passing; the daemon decides whether to look it up
const PASSING_CHECK_THROTTLE_MS = 60_000;

export function getMachineCliUpdate(machine: Machine | null | undefined): MachineCliUpdate {
    const running = machine?.metadata?.happyCliVersion;
    const status = machine?.daemonState?.cliUpdate;
    const version = status?.targetVersion ?? status?.latestVersion;
    if (!machine || !running || !status || !version || compareVersions(version, running) <= 0) {
        return NONE;
    }
    // Kept while the machine is offline: the daemon goes away to restart on the new version
    if (status.state === 'installing') {
        return { state: 'installing', version };
    }
    if (!machine.active) {
        return NONE;
    }
    if (status.state === 'queued') {
        return { state: 'queued', version };
    }
    if (status.state === 'failed') {
        return { state: 'failed', version, error: status.error ?? '' };
    }
    return { state: 'available', version };
}

/** Whether any agent CLI on the machine is currently installing or queued on the daemon. */
export function isAnyAgentCliActive(machine: Machine | null | undefined): boolean {
    return (machine?.daemonState?.agentClis ?? []).some((cli) => cli.state === 'installing' || cli.state === 'queued');
}

/** Combines daemon-reported Happy CLI update state with a client-side fallback queue (for older daemons). */
export function getEffectiveMachineCliUpdate(
    machine: Machine | null | undefined,
    localQueuedVersion: string | null,
): MachineCliUpdate {
    const base = getMachineCliUpdate(machine);
    if (!localQueuedVersion || !machine?.active) return base;
    if (base.state === 'installing' || base.state === 'queued' || base.state === 'none') return base;
    return { state: 'queued', version: localQueuedVersion };
}

/**
 * View shown by the Happy CLI update dialog: once an install has been started (`startedVersion`),
 * hold the `installing` view until the daemon either reaches that version or reports a fresh
 * failure (ignoring an earlier failure from before a retry until `installing` has been observed).
 */
export function resolveCliUpdateModalView(input: {
    updateState: MachineCliUpdate['state'];
    running: string;
    startedVersion: string | null;
    startedFromFailed: boolean;
    sawInstalling: boolean;
}): 'success' | MachineCliUpdate['state'] {
    const { updateState, running, startedVersion, startedFromFailed, sawInstalling } = input;
    if (startedVersion && running && compareVersions(running, startedVersion) >= 0) {
        return 'success';
    }
    if (startedVersion) {
        if (updateState === 'failed' && (!startedFromFailed || sawInstalling)) {
            return 'failed';
        }
        if (updateState === 'queued') {
            return 'queued';
        }
        return 'installing';
    }
    return updateState;
}

/** The agent CLIs of an online machine with an update, in the daemon's order. */
export function getMachineAgentCliUpdates(machine: Machine | null | undefined): AgentCliUpdate[] {
    if (!machine?.active) return [];
    return (machine.daemonState?.agentClis ?? []).flatMap((cli): AgentCliUpdate[] => {
        const agent = cli.agent;
        if (!isAgentChoice(agent)) return [];
        if (cli.state === 'installing' || cli.state === 'queued') return [{ agent, state: 'installing' }];
        if (cli.state === 'failed') return [{ agent, state: 'failed', error: cli.error ?? '' }];
        return agentCliHasUpdate(cli) ? [{ agent, state: 'available', version: cli.latestVersion! }] : [];
    });
}

const PRESSING_FIRST = ['failed', 'installing', 'available'] as const;


export function getMachineUpdates(machine: Machine | null | undefined): MachineUpdates {
    const cli = getMachineCliUpdate(machine);
    const agents = getMachineAgentCliUpdates(machine);
    const states: string[] = [cli.state === 'queued' ? 'installing' : cli.state, ...agents.map((update) => update.state)];
    return { state: PRESSING_FIRST.find((state) => states.includes(state)) ?? 'none', cli, agents };
}

/**
 * The CLI version a live session can be restarted on: the one its machine's daemon now runs, when
 * that is newer than the version the session was started with. Null when the session is inactive
 * or already hibernated (a hibernated session has no running CLI process and will launch on the
 * machine's current CLI when woken).
 */
export function getSessionCliUpgrade(
    session: Pick<Session, 'active' | 'hibernated' | 'metadata'> | null | undefined,
    machine: Machine | null | undefined,
): string | null {
    if (!session?.active || session.hibernated) return null;
    const sessionVersion = session.metadata?.version;
    const daemonVersion = machine?.metadata?.happyCliVersion;
    if (!sessionVersion || !daemonVersion) return null;
    return compareVersions(daemonVersion, sessionVersion) > 0 ? daemonVersion : null;
}

const lastPassingCheck = new Map<string, number>();

/** Ask a machine's daemon to look up the latest CLI if its last lookup is over 10 minutes old. */
export function requestCliUpdateCheck(machineId: string) {
    const machine = storage.getState().machines[machineId];
    const last = lastPassingCheck.get(machineId) ?? 0;
    if (!machine?.active || Date.now() - last < PASSING_CHECK_THROTTLE_MS) return;
    lastPassingCheck.set(machineId, Date.now());
    machineCheckCliUpdate(machineId, CLI_UPDATE_CHECK_MAX_AGE_MS).catch(() => {
        // The daemon checks hourly by itself anyway
    });
}

/**
 * Follow an install started from the app until the daemon runs the new version or reports a
 * failure. Gives up after a while: an install that never finishes is then left to the UI.
 */
export function watchCliInstall(machineId: string, version: string, onDone: (result: 'installed' | 'failed') => void) {
    let unsubscribe: (() => void) | null = null;
    const finish = (result: 'installed' | 'failed' | null) => {
        unsubscribe?.();
        unsubscribe = null;
        clearTimeout(timeout);
        if (result) onDone(result);
    };
    // A failure from an earlier attempt may still be in the state until this one is reported
    let sawInstalling = false;
    const evaluate = () => {
        const machine = storage.getState().machines[machineId];
        const running = machine?.metadata?.happyCliVersion;
        const state = getMachineCliUpdate(machine).state;
        sawInstalling ||= state === 'installing' || state === 'queued';
        if (running && compareVersions(running, version) >= 0) {
            finish('installed');
        } else if (sawInstalling && state === 'failed') {
            finish('failed');
        }
    };
    const timeout = setTimeout(() => finish(null), 15 * 60_000);
    unsubscribe = storage.subscribe(evaluate);
    return () => finish(null);
}

const LOCAL_QUEUE_RETRY_MS = 2_000;
const LOCAL_QUEUE_MAX_WAIT_MS = 20 * 60_000;

type LocalCliQueueEntry = {
    version: string;
    evaluate: () => void;
    cleanup: () => void;
};

const localQueuedCliUpdates = new Map<string, LocalCliQueueEntry>();
const localQueueListeners = new Set<() => void>();
const machinesWithLocalAgentActivity = new Set<string>();

function notifyLocalCliQueue() {
    for (const listener of localQueueListeners) listener();
}

export function getLocalQueuedCliUpdate(machineId: string | undefined): string | null {
    if (!machineId) return null;
    return localQueuedCliUpdates.get(machineId)?.version ?? null;
}

export function subscribeLocalQueuedCliUpdates(listener: () => void): () => void {
    localQueueListeners.add(listener);
    return () => {
        localQueueListeners.delete(listener);
    };
}

/** Tracks client-side agent CLI activity (in-flight RPCs or local fallback queue) so Happy CLI waits for them too. */
export function setMachineLocalAgentActivity(machineId: string, active: boolean) {
    const had = machinesWithLocalAgentActivity.has(machineId);
    if (active) machinesWithLocalAgentActivity.add(machineId);
    else machinesWithLocalAgentActivity.delete(machineId);
    if (had && !active) {
        localQueuedCliUpdates.get(machineId)?.evaluate();
    }
}

export function clearLocalQueuedCliUpdate(machineId: string) {
    const existing = localQueuedCliUpdates.get(machineId);
    if (!existing) return;
    existing.cleanup();
}

export type LocalCliQueueCallbacks = {
    /** True when agent updates were just triggered and daemonState.agentClis may not have broadcast yet. */
    expectAgentStart?: boolean;
    onStarted?: (version: string) => void;
    onUpToDate?: () => void;
    onUnsupported?: (reason: string) => void;
    onFailed?: (error?: string) => void;
};

/**
 * Client-side fallback queue for Happy CLI updates on older daemons that return `busy` while
 * agent CLI updates hold the daemon's update lock. Waits until agent CLI updates finish, then
 * dispatches `machineUpdateCli`.
 */
export function enqueueLocalCliUpdate(
    machineId: string,
    version: string,
    callbacks: LocalCliQueueCallbacks = {},
): void {
    if (localQueuedCliUpdates.has(machineId)) return;

    let sawAgentActive = isAnyAgentCliActive(storage.getState().machines[machineId])
        || machinesWithLocalAgentActivity.has(machineId);
    let dispatching = false;
    let disposed = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let unsubscribe: (() => void) | null = null;

    const clearRetry = () => {
        if (retryTimer) {
            clearTimeout(retryTimer);
            retryTimer = null;
        }
    };

    const finish = () => {
        if (disposed) return;
        disposed = true;
        clearRetry();
        clearTimeout(maxWaitTimer);
        unsubscribe?.();
        unsubscribe = null;
        if (localQueuedCliUpdates.get(machineId)?.cleanup === finish) {
            localQueuedCliUpdates.delete(machineId);
            notifyLocalCliQueue();
        }
    };

    const scheduleRetry = () => {
        if (disposed || retryTimer) return;
        retryTimer = setTimeout(() => {
            retryTimer = null;
            evaluate(true);
        }, LOCAL_QUEUE_RETRY_MS);
    };

    const dispatch = async () => {
        if (disposed || dispatching) return;
        dispatching = true;
        clearRetry();
        try {
            const result = await machineUpdateCli(machineId);
            if (disposed) return;
            switch (result.status) {
                case 'started': {
                    const startedVersion = result.latestVersion ?? version;
                    finish();
                    callbacks.onStarted?.(startedVersion);
                    break;
                }
                case 'busy': {
                    const machine = storage.getState().machines[machineId];
                    if (isAnyAgentCliActive(machine) || machinesWithLocalAgentActivity.has(machineId)) {
                        sawAgentActive = true;
                    } else {
                        scheduleRetry();
                    }
                    break;
                }
                case 'up-to-date':
                    finish();
                    callbacks.onUpToDate?.();
                    break;
                case 'unsupported':
                    finish();
                    callbacks.onUnsupported?.(result.reason ?? 'no-permission');
                    break;
                default:
                    finish();
                    callbacks.onFailed?.();
                    break;
            }
        } catch (error) {
            if (disposed) return;
            finish();
            callbacks.onFailed?.(error instanceof Error ? error.message : String(error));
        } finally {
            dispatching = false;
        }
    };

    const evaluate = (fromTimer = false) => {
        if (disposed || dispatching) return;
        const machine = storage.getState().machines[machineId];
        if (!machine?.active) {
            finish();
            return;
        }
        const running = machine.metadata?.happyCliVersion;
        if (running && compareVersions(running, version) >= 0) {
            finish();
            return;
        }
        const cliState = machine.daemonState?.cliUpdate?.state;
        if (cliState === 'installing' || cliState === 'queued') {
            finish();
            return;
        }
        const agentActive = isAnyAgentCliActive(machine) || machinesWithLocalAgentActivity.has(machineId);
        if (agentActive) {
            sawAgentActive = true;
            clearRetry();
            return;
        }
        if (sawAgentActive || !callbacks.expectAgentStart || fromTimer) {
            void dispatch();
        } else {
            scheduleRetry();
        }
    };

    const maxWaitTimer = setTimeout(() => {
        finish();
    }, LOCAL_QUEUE_MAX_WAIT_MS);

    localQueuedCliUpdates.set(machineId, { version, evaluate: () => evaluate(false), cleanup: finish });
    unsubscribe = storage.subscribe(() => evaluate(false));
    notifyLocalCliQueue();

    if (!sawAgentActive && callbacks.expectAgentStart) {
        scheduleRetry();
    } else {
        evaluate(false);
    }
}
