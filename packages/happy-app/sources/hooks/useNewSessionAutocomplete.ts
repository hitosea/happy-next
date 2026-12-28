import * as React from 'react';
import { getNewSessionSuggestions, getSessionMentionSuggestions } from '@/components/autocomplete/suggestions';
import { machineDiscoverCapabilities } from '@/sync/ops';
import type { SessionCapabilities } from '@/sync/storageTypes';
import type { QoderBuild } from '@/utils/agentChoice';

/**
 * `/`, `$`, and `#` autocomplete for the new-session input. Commands and skills come from
 * capabilities the daemon discovered for the chosen directory and agent, Quick Commands come
 * from local settings scoped to `repoKeys`, and `#` mentions resolve directly from local
 * session state without waiting on daemon discovery.
 */
export function useNewSessionAutocomplete(
    machineId: string | null | undefined,
    directory: string | null | undefined,
    agent: 'claude' | 'codex' | 'gemini' | 'antigravity' | 'deepseek' | 'qoder',
    qoderBuild?: QoderBuild,
    repoKeys?: readonly (string | null | undefined)[],
) {
    const [capabilities, setCapabilities] = React.useState<{
        key: string;
        value: SessionCapabilities | null;
    } | null>(null);
    const key = machineId && directory ? `${machineId}\n${directory}\n${agent}\n${qoderBuild ?? ''}` : null;

    // Fetch capabilities in the background so local Quick Commands and `#` mentions resolve
    // immediately without waiting on daemon RPC; once discovery resolves, `suggestions` updates
    // and useActiveSuggestions refreshes any open `/` or `$` popup automatically.
    React.useEffect(() => {
        if (!key || !machineId || !directory) {
            setCapabilities(null);
            return;
        }
        let cancelled = false;
        machineDiscoverCapabilities(machineId, agent, directory, qoderBuild)
            .then((result) => {
                if (!cancelled) {
                    setCapabilities({ key, value: result });
                }
            })
            .catch((error) => {
                console.warn('Failed to discover capabilities for new session:', error);
                if (!cancelled) {
                    setCapabilities({ key, value: null });
                }
            });
        return () => {
            cancelled = true;
        };
    }, [key, machineId, directory, agent, qoderBuild]);

    const activeCapabilities = key && capabilities?.key === key ? capabilities.value : null;

    const suggestions = React.useCallback(async (query: string) => {
        if (query.startsWith('#')) {
            return getSessionMentionSuggestions(null, query);
        }
        return getNewSessionSuggestions(activeCapabilities, agent, query, { repoKeys });
    }, [activeCapabilities, agent, repoKeys]);

    const prefixes = React.useMemo(() => agent === 'codex' ? ['#', '/', '$'] : ['#', '/'], [agent]);

    return { prefixes, suggestions };
}
