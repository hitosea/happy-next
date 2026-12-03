import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AgentModel } from 'happy-wire';
import { machineListAgentModels, machineQoderModelDescriptions, type QoderModelDescriptions } from '@/sync/ops';
import { loadAgentModelsByMachine, saveAgentModels } from '@/sync/persistence';
import { useLatestSessionModels } from '@/sync/storage';
import { getCurrentLanguage } from '@/text';
import type { AgentChoice } from '@/utils/agentChoice';

/** A model for the picker; `detail` is Qoder's own description, when known. */
export type PickerModel = AgentModel & { detail?: string };

/**
 * The models to show, and whether they are the machine's own list as its CLI gave it this launch
 * (`complete`): only then may a saved choice the list lacks be judged gone. `loading`: there is no
 * list to show yet and the machine is being asked for one. `refresh`: silently asks the machine for
 * the current agent's latest models, updating in place on success and preserving the old list on failure.
 */
export type AgentModelsState = {
    models: PickerModel[] | undefined;
    complete: boolean;
    loading: boolean;
    refresh: () => void;
};

// Models belong to an agent's CLI and account on a machine (Qoder and Qoder CN have their own), so one
// lookup per machine and agent serves every screen. Each list is also saved, so after a reload the last
// one shows while the machine is asked again.
let savedModels: Map<string, AgentModel[]> | null = null;
const answered = new Set<string>();
// A failed lookup (the machine offline, its daemon restarting) is tried again while a screen shows the
// list: after 5 s, 10 s and 30 s, then once a minute.
const RETRY_DELAYS_MS = [5_000, 10_000, 30_000, 60_000];
const asking = new Set<string>();
const refreshing = new Set<string>();
const listenersByKey = new Map<string, Set<() => void>>();

function ensureSavedModels(): Map<string, AgentModel[]> {
    savedModels ??= new Map(Object.entries(loadAgentModelsByMachine()));
    return savedModels;
}

function knownModels(key: string): AgentModel[] | undefined {
    return ensureSavedModels().get(key);
}

function storeModels(key: string, models: AgentModel[]): void {
    answered.add(key);
    ensureSavedModels().set(key, models);
    saveAgentModels(key, models);
    for (const notify of listenersByKey.get(key) ?? []) {
        notify();
    }
}

function subscribeModels(key: string, listener: () => void): () => void {
    let listeners = listenersByKey.get(key);
    if (!listeners) {
        listeners = new Set();
        listenersByKey.set(key, listeners);
    }
    listeners.add(listener);
    return () => {
        listeners?.delete(listener);
        if (listeners && listeners.size === 0) {
            listenersByKey.delete(key);
        }
    };
}

const descriptionsByMachine = new Map<string, QoderModelDescriptions>();
const descriptionsAsked = new Set<string>();

export type UseAgentModelsOptions = {
    /** Silently refresh the current agent's models whenever this screen mounts or switches machine/agent. */
    refreshOnMount?: boolean;
};

/**
 * Models `agent` offers on `machineId`, with their efforts and context windows, the same way for
 * every agent: the machine's daemon keeps the list its CLI gave and refreshes it, and is asked once
 * per launch when the agent is picked, and asked again after a failure while the list is shown. Until it answers, the
 * list it gave last time is used; failing that, the models the most recently updated session of the
 * agent reported (only Antigravity's, DeepSeek's and Qoder's sessions report them).
 *
 * Qoder describes models with tags only; its sentences come from its text bundle: the copy qodercli
 * cached shows first, then the current bundle replaces it once downloaded.
 */
export function useAgentModels(
    machineId: string | null | undefined,
    agent: AgentChoice | null | undefined,
    options?: UseAgentModelsOptions,
): AgentModelsState {
    const refreshOnMount = options?.refreshOnMount === true;
    const latestSessionModels = useLatestSessionModels(agent ?? null);
    const key = machineId && agent ? `${machineId}:${agent}` : null;
    const [machineModels, setMachineModels] = useState(() => (key ? knownModels(key) : undefined));
    const [complete, setComplete] = useState(() => !!key && answered.has(key));
    const isQoder = agent === 'qoder' || agent === 'qodercn';
    const [descriptions, setDescriptions] = useState(() => (key ? descriptionsByMachine.get(key) : undefined));

    const refresh = useCallback(() => {
        if (!machineId || !agent || !key || refreshing.has(key)) return;
        refreshing.add(key);
        machineListAgentModels(machineId, agent, { refresh: true })
            .then((result) => {
                if (!result.success || !result.models?.length) return;
                storeModels(key, result.models);
            })
            .finally(() => {
                refreshing.delete(key);
            });
    }, [machineId, agent, key]);

    useEffect(() => {
        setMachineModels(key ? knownModels(key) : undefined);
        setComplete(!!key && answered.has(key));
        if (!machineId || !agent || !key) return;
        const unsubscribe = subscribeModels(key, () => {
            setMachineModels(knownModels(key));
            setComplete(answered.has(key));
        });
        let cancelled = false;
        let retry: ReturnType<typeof setTimeout> | undefined;
        const later = (attempt: number) => {
            if (!cancelled) retry = setTimeout(() => ask(attempt + 1), RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)]);
        };
        const ask = (attempt: number) => {
            if (answered.has(key)) {
                setMachineModels(knownModels(key));
                setComplete(true);
                return;
            }
            // Another screen is asking already; look again once it may have its answer.
            if (asking.has(key)) return later(attempt);
            asking.add(key);
            machineListAgentModels(machineId, agent).then((result) => {
                asking.delete(key);
                if (!result.success || !result.models?.length) return later(attempt);
                storeModels(key, result.models);
                if (refreshOnMount && !cancelled) refresh();
            });
        };
        if (refreshOnMount && (answered.has(key) || knownModels(key)?.length)) {
            refresh();
        } else if (!answered.has(key)) {
            ask(0);
        }
        return () => {
            cancelled = true;
            clearTimeout(retry);
            unsubscribe();
        };
    }, [machineId, agent, key, refreshOnMount, refresh]);

    useEffect(() => {
        setDescriptions(key ? descriptionsByMachine.get(key) : undefined);
        if (!isQoder || !machineId || !key || descriptionsAsked.has(key)) return;
        descriptionsAsked.add(key);
        const build = agent === 'qodercn' ? 'cn' : 'intl';
        let cancelled = false;
        let latestArrived = false;
        const show = (next: QoderModelDescriptions | null) => {
            if (!next) return;
            descriptionsByMachine.set(key, next);
            if (!cancelled) setDescriptions(next);
        };
        machineQoderModelDescriptions(machineId, build, 'cache').then((cached) => {
            if (!latestArrived) show(cached);
        });
        machineQoderModelDescriptions(machineId, build, 'latest').then((latest) => {
            latestArrived = !!latest;
            show(latest);
            // A failed download is asked again next time this Qoder is picked.
            if (!latest) descriptionsAsked.delete(key);
        });
        return () => {
            cancelled = true;
        };
    }, [machineId, agent, key, isQoder]);

    const models: AgentModel[] | undefined = machineModels ?? latestSessionModels;
    const described = useMemo(() => {
        if (!descriptions) return models;
        const texts = getCurrentLanguage().startsWith('zh') ? descriptions.zh : descriptions.en;
        return models?.map((model) => ({ ...model, detail: texts[model.code] ?? descriptions.en[model.code] }));
    }, [models, descriptions]);
    return { models: described, complete, loading: !!key && !complete && !described?.length, refresh };
}
