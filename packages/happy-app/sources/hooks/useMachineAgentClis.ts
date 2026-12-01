import * as React from 'react';
import { Modal } from '@/modal';
import { showToast } from '@/components/Toast';
import { machineUpdateAgentCli } from '@/sync/ops';
import type { AgentCliStatus, Machine } from '@/sync/storageTypes';
import { isAgentChoice, type AgentChoice } from '@/utils/agentChoice';
import { agentCliHasUpdate } from '@/utils/cliUpdate';
import { t } from '@/text';

export type MachineAgentCli = AgentCliStatus & { agent: AgentChoice };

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
        () => (reported ?? []).filter((cli): cli is MachineAgentCli => isAgentChoice(cli.agent)),
        [reported],
    );

    const [pendingAgents, setPendingAgents] = React.useState<Set<AgentChoice>>(() => new Set());
    const [localQueue, setLocalQueue] = React.useState<AgentChoice[]>([]);

    const clisRef = React.useRef(clis);
    clisRef.current = clis;
    const machineIdRef = React.useRef(machineId);
    machineIdRef.current = machineId;
    const localQueueRef = React.useRef(localQueue);
    localQueueRef.current = localQueue;
    const pendingRef = React.useRef(pendingAgents);
    pendingRef.current = pendingAgents;

    React.useEffect(() => {
        setPendingAgents(new Set());
        setLocalQueue([]);
    }, [machineId]);

    const addPending = React.useCallback((agents: AgentChoice[]) => {
        if (!agents.length) return;
        setPendingAgents((prev) => {
            const next = new Set(prev);
            for (const a of agents) next.add(a);
            return next;
        });
    }, []);

    const removePending = React.useCallback((agents: AgentChoice[]) => {
        if (!agents.length) return;
        setPendingAgents((prev) => {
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

    const update = React.useCallback(async (agent?: AgentChoice) => {
        const targetMachineId = machineIdRef.current;
        if (!targetMachineId) return;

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

        if (!targets.length) return;

        addPending(targets);
        try {
            const { status } = await machineUpdateAgentCli(targetMachineId, agent);
            if (machineIdRef.current !== targetMachineId) return;
            if (status === 'busy') {
                // Older daemons reject a second agent CLI update while one is already installing;
                // fall back to a local queue when another agent CLI is what holds the lock.
                const daemonAgentBusy = clisRef.current.some((cli) => cli.state === 'installing' || cli.state === 'queued');
                if (daemonAgentBusy) {
                    enqueueLocal(targets);
                } else {
                    showToast(t('cliUpdate.busy'), { icon: null });
                }
            }
            if (status === 'up-to-date') showToast(t('cliUpdate.upToDate'));
            if (status === 'unsupported') Modal.alert(t('common.error'), t('cliUpdate.agentUnsupported'));
        } catch (error) {
            if (machineIdRef.current !== targetMachineId) return;
            Modal.alert(t('common.error'), error instanceof Error ? error.message : String(error));
        } finally {
            if (machineIdRef.current === targetMachineId) {
                removePending(targets);
            }
        }
    }, [addPending, enqueueLocal, removePending]);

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

    const queuedAgents = React.useMemo(() => new Set(localQueue), [localQueue]);

    return { clis, pendingAgents, queuedAgents, update };
}
