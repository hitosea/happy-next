import * as React from 'react';
import { getNewSessionSuggestions, getSessionMentionSuggestions } from '@/components/autocomplete/suggestions';
import { machineDiscoverCapabilities } from '@/sync/ops';
import type { SessionCapabilities } from '@/sync/storageTypes';
import type { QoderBuild } from '@/utils/agentChoice';

/**
 * `/`, `$`, and `#` autocomplete for the new-session input. Commands and skills come from
 * capabilities the daemon discovered for the chosen directory and agent, while `#` mentions
 * resolve directly from local session state without waiting on daemon discovery.
 */
export function useNewSessionAutocomplete(
    machineId: string | null | undefined,
    directory: string | null | undefined,
    agent: 'claude' | 'codex' | 'gemini' | 'antigravity' | 'deepseek' | 'qoder',
    qoderBuild?: QoderBuild,
) {
    const fetchRef = React.useRef<{ key: string; promise: Promise<SessionCapabilities | null> } | null>(null);
    const key = machineId && directory ? `${machineId}\n${directory}\n${agent}\n${qoderBuild ?? ''}` : null;

    const load = React.useCallback((): Promise<SessionCapabilities | null> => {
        if (!key || !machineId || !directory) {
            return Promise.resolve(null);
        }
        if (fetchRef.current?.key === key) {
            return fetchRef.current.promise;
        }
        const promise = machineDiscoverCapabilities(machineId, agent, directory, qoderBuild).catch((error) => {
            console.warn('Failed to discover capabilities for new session:', error);
            if (fetchRef.current?.promise === promise) {
                fetchRef.current = null;
            }
            return null;
        });
        fetchRef.current = { key, promise };
        return promise;
    }, [key, machineId, directory, agent, qoderBuild]);

    // Refetch on every change so commands/skills added on disk show up when the user revisits
    React.useEffect(() => {
        fetchRef.current = null;
        load();
    }, [load]);

    const suggestions = React.useCallback(async (query: string) => {
        if (query.startsWith('#')) {
            return getSessionMentionSuggestions(null, query);
        }
        const capabilities = await load();
        return capabilities ? getNewSessionSuggestions(capabilities, agent, query) : [];
    }, [load, agent]);

    const prefixes = React.useMemo(() => agent === 'codex' ? ['#', '/', '$'] : ['#', '/'], [agent]);

    return { prefixes, suggestions };
}
