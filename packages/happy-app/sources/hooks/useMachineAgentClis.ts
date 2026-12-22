import * as React from 'react';
import { Modal } from '@/modal';
import { showToast } from '@/components/Toast';
import { machineUpdateAgentCli } from '@/sync/ops';
import type { AgentCliStatus, Machine } from '@/sync/storageTypes';
import { AGENT_CHOICES, isAgentChoice, type AgentChoice } from '@/utils/agentChoice';
import { agentCliHasUpdate, setMachineLocalAgentActivity } from '@/utils/cliUpdate';
import { t } from '@/text';

export type MachineAgentCli = AgentCliStatus & { agent: AgentChoice };

/** Fallback limit for waiting on `daemonState.agentClis` to reflect a `started` RPC response. */
export const AGENT_CLI_SYNC_TIMEOUT_MS = 10_000;

/** Snapshot captured when a `started` update waits for `daemonState.agentClis` to catch up. */
export type AwaitingSyncEntry = {
    version: string | undefined;
    startedAt: number;
};

/**
 * Drops entries whose update has been picked up by `daemonState.agentClis`, already completed,
 * timed out, or lost connectivity. Keeps the remaining entries so the UI does not flash back
 * to the "Update" button during the gap between RPC response and machine-state broadcast.
 */
export function pruneAwaitingSync(
    entries: ReadonlyMap<AgentChoice, AwaitingSyncEntry>,
    clis: readonly MachineAgentCli[],
    now: number,
    online: boolean,
): Map<AgentChoice, AwaitingSyncEntry> {
    if (!entries.size) return new Map();
    if (!online) return new Map();
    const byAgent = new Map(clis.map((cli) => [cli.agent, cli]));
    const next = new Map<AgentChoice, AwaitingSyncEntry>();
    for (const [agent, entry] of entries) {
        if (now - entry.startedAt >= AGENT_CLI_SYNC_TIMEOUT_MS) continue;
        const cli = byAgent.get(agent);
        if (!cli) continue;
        if (cli.state === 'installing' || cli.state === 'queued' || cli.state === 'failed') continue;
        if (cli.version !== entry.version || !agentCliHasUpdate(cli)) continue;
        next.set(agent, entry);
    }
    return next;
}

function mapsHaveSameKeys<K>(a: ReadonlyMap<K, unknown>, b: ReadonlyMap<K, unknown>): boolean {
    if (a.size !== b.size) return false;
    for (const key of a.keys()) {
        if (!b.has(key)) return false;
    }
    return true;
}

/**
 * The agent CLIs installed on a machine, as its daemon reports them in `daemonState.agentClis`, with
 * the update action: one agent's CLI, or with no agent every remaining one with a newer version.
 *
 * Daemons that support queueing accept additional update requests while one is already running and
 * append them to their queue (`queued` -> `installing`). For older daemons that answer `busy` while
 * another agent CLI is installing, this hook keeps a local fallback queue and starts each queued
 * agent as the previous one finishes.
 */
export function useMachineAgentClis(machine: Machine | null | undefined) {
    const machineId = machine?.id;
    const online = !!machine?.active;
    const reported = machine?.daemonState?.agentClis;
    const clis = React.useMemo(
        () => (reported ?? [])
            .filter((cli): cli is MachineAgentCli => isAgentChoice(cli.agent))
            .sort((a, b) => AGENT_CHOICES.indexOf(a.agent) - AGENT_CHOICES.indexOf(b.agent)),
        [reported],
    );

    const [inFlightAgents, setInFlightAgents] = React.useState<Set<AgentChoice>>(() => new Set());
    const [awaitingSync, setAwaitingSync] = React.useState<Map<AgentChoice, AwaitingSyncEntry>>(() => new Map());
    const [localQueue, setLocalQueue] = React.useState<AgentChoice[]>([]);

    const clisRef = React.useRef(clis);
    clisRef.current = clis;
    const machineIdRef = React.useRef(machineId);
    machineIdRef.current = machineId;
    const localQueueRef = React.useRef(localQueue);
    localQueueRef.current = localQueue;
    const pendingRef = React.useRef<Set<AgentChoice>>(new Set());

    // Keep insertion order with already-started (awaitingSync) agents before newly clicked in-flight ones
    const pendingAgents = React.useMemo(() => {
        if (!awaitingSync.size) return inFlightAgents;
        const merged = new Set<AgentChoice>(awaitingSync.keys());
        for (const agent of inFlightAgents) merged.add(agent);
        return merged;
    }, [awaitingSync, inFlightAgents]);
    pendingRef.current = pendingAgents;

    React.useEffect(() => {
        setInFlightAgents(new Set());
        setAwaitingSync(new Map());
        setLocalQueue([]);
    }, [machineId]);

    const addInFlight = React.useCallback((agents: AgentChoice[]) => {
        if (!agents.length) return;
        setInFlightAgents((prev) => {
            const next = new Set(prev);
            for (const a of agents) next.add(a);
            return next;
        });
    }, []);

    const removeInFlight = React.useCallback((agents: AgentChoice[]) => {
        if (!agents.length) return;
        setInFlightAgents((prev) => {
            let changed = false;
            const next = new Set(prev);
            for (const a of agents) {
                if (next.delete(a)) changed = true;
            }
            return changed ? next : prev;
        });
    }, []);

    const enqueueLocal = React.useCallback((agents: AgentChoice[]) => {
        if (!agents.length) return;
        setLocalQueue((prev) => {
            const next = [...prev];
            let changed = false;
            for (const a of agents) {
                if (!next.includes(a)) {
                    next.push(a);
                    changed = true;
                }
            }
            return changed ? next : prev;
        });
    }, []);

    const update = React.useCallback(async (agent?: AgentChoice): Promise<'started' | 'queued' | 'none' | 'up-to-date' | 'busy' | 'failed'> => {
        const targetMachineId = machineIdRef.current;
        if (!targetMachineId) return 'none';

        const currentClis = clisRef.current;
        const targets: AgentChoice[] = agent
            ? [agent]
            : currentClis
                .filter((cli) =>
                    cli.updatable
                    && agentCliHasUpdate(cli)
                    && cli.state !== 'installing'
                    && cli.state !== 'queued'
                    && !pendingRef.current.has(cli.agent)
                    && !localQueueRef.current.includes(cli.agent),
                )
                .map((cli) => cli.agent);

        if (!targets.length) return 'none';

        const versionSnapshot = new Map(currentClis.map((cli) => [cli.agent, cli.version]));
        addInFlight(targets);
        try {
            const { status } = await machineUpdateAgentCli(targetMachineId, agent);
            if (machineIdRef.current !== targetMachineId) return 'none';
            if (status === 'started') {
                // Hold the optimistic updating/queued state until `daemonState.agentClis` catches up
                // with the RPC response, preventing a flash back to the "Update" button.
                const now = Date.now();
                const latestByAgent = new Map(clisRef.current.map((cli) => [cli.agent, cli]));
                const toHold = targets.filter((a) => {
                    const cli = latestByAgent.get(a);
                    if (!cli) return false;
                    if (cli.state === 'installing' || cli.state === 'queued' || cli.state === 'failed') return false;
                    if (cli.version !== versionSnapshot.get(a) || !agentCliHasUpdate(cli)) return false;
                    return true;
                });
                if (toHold.length) {
                    setAwaitingSync((prev) => {
                        const next = new Map(prev);
                        for (const a of toHold) {
                            next.set(a, { version: versionSnapshot.get(a), startedAt: now });
                        }
                        return next;
                    });
                }
                return 'started';
            } else if (status === 'busy') {
                // Older daemons reject a second agent CLI update while one is already installing;
                // fall back to a local queue when another agent CLI is what holds the lock.
                const daemonAgentBusy = clisRef.current.some((cli) => cli.state === 'installing' || cli.state === 'queued');
                if (daemonAgentBusy) {
                    enqueueLocal(targets);
                    return 'queued';
                } else {
                    showToast(t('cliUpdate.busy'), { icon: null });
                    return 'busy';
                }
            } else if (status === 'up-to-date') {
                showToast(t('cliUpdate.upToDate'));
                return 'up-to-date';
            } else if (status === 'unsupported') {
                Modal.alert(t('common.error'), t('cliUpdate.agentUnsupported'));
                return 'failed';
            }
            return 'failed';
        } catch (error) {
            if (machineIdRef.current !== targetMachineId) return 'none';
            Modal.alert(t('common.error'), error instanceof Error ? error.message : String(error));
            return 'failed';
        } finally {
            if (machineIdRef.current === targetMachineId) {
                removeInFlight(targets);
            }
        }
    }, [addInFlight, enqueueLocal, removeInFlight]);

    // Release awaiting-sync entries once daemon state catches up, the machine goes offline, or the timeout elapses.
    React.useEffect(() => {
        if (!awaitingSync.size) return;
        const now = Date.now();
        const pruned = pruneAwaitingSync(awaitingSync, clis, now, online);
        if (!mapsHaveSameKeys(awaitingSync, pruned)) {
            setAwaitingSync(pruned);
            return;
        }
        let earliestExpiry = Infinity;
        for (const entry of awaitingSync.values()) {
            earliestExpiry = Math.min(earliestExpiry, entry.startedAt + AGENT_CLI_SYNC_TIMEOUT_MS);
        }
        const delay = Math.max(0, earliestExpiry - now);
        const timer = setTimeout(() => {
            setAwaitingSync((prev) => {
                const next = pruneAwaitingSync(prev, clisRef.current, Date.now(), online);
                return mapsHaveSameKeys(prev, next) ? prev : next;
            });
        }, delay);
        return () => clearTimeout(timer);
    }, [awaitingSync, clis, online]);

    // Prune local fallback queue entries once the daemon picked them up or they disappear,
    // and dispatch the next locally queued agent once the daemon finishes its active install.
    React.useEffect(() => {
        if (!localQueue.length) return;
        if (!online) {
            setLocalQueue([]);
            return;
        }
        const byAgent = new Map(clis.map((cli) => [cli.agent, cli]));
        const pruned = localQueue.filter((agent) => {
            const cli = byAgent.get(agent);
            return cli && cli.state !== 'installing' && cli.state !== 'queued';
        });
        if (pruned.length !== localQueue.length) {
            setLocalQueue(pruned);
            return;
        }
        const daemonBusy = clis.some((cli) => cli.state === 'installing' || cli.state === 'queued');
        if (daemonBusy || pendingAgents.size > 0) return;

        const [nextAgent, ...rest] = localQueue;
        setLocalQueue(rest);
        void update(nextAgent);
    }, [clis, localQueue, online, pendingAgents.size, update]);

    React.useEffect(() => {
        if (!machineId) return;
        const active = online && (localQueue.length > 0 || pendingAgents.size > 0);
        setMachineLocalAgentActivity(machineId, active);
        return () => {
            setMachineLocalAgentActivity(machineId, false);
        };
    }, [machineId, online, localQueue.length, pendingAgents.size]);

    const queuedAgents = React.useMemo(() => new Set(localQueue), [localQueue]);

    return { clis, pendingAgents, queuedAgents, update };
}
