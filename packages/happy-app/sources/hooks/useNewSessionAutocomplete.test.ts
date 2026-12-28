import React, { act } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error react-test-renderer does not ship types in this workspace.
import { create } from 'react-test-renderer';
import type { SessionCapabilities } from '@/sync/storageTypes';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
    machineDiscoverCapabilities: vi.fn(),
    getNewSessionSuggestions: vi.fn(),
    getSessionMentionSuggestions: vi.fn(),
}));

vi.mock('@/sync/ops', () => ({
    machineDiscoverCapabilities: mocks.machineDiscoverCapabilities,
}));

vi.mock('@/components/autocomplete/suggestions', () => ({
    getNewSessionSuggestions: mocks.getNewSessionSuggestions,
    getSessionMentionSuggestions: mocks.getSessionMentionSuggestions,
}));

import { useNewSessionAutocomplete } from './useNewSessionAutocomplete';

type HookProps = {
    machineId?: string | null;
    directory?: string | null;
    agent: 'claude' | 'codex' | 'gemini' | 'antigravity' | 'deepseek' | 'qoder';
    repoKeys?: readonly string[];
};

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

describe('useNewSessionAutocomplete', () => {
    beforeEach(() => {
        mocks.machineDiscoverCapabilities.mockReset();
        mocks.getNewSessionSuggestions.mockReset();
        mocks.getSessionMentionSuggestions.mockReset();
        mocks.getNewSessionSuggestions.mockImplementation((capabilities, _agent, query) => {
            const items = capabilities ? [{ key: 'cmd-release', text: '/release' }] : [];
            return [...items, { key: `quick-${query}`, text: 'Quick Prompt', kind: 'quick-command' }];
        });
        mocks.getSessionMentionSuggestions.mockReturnValue([{ key: 'session-1', text: '#S1' }]);
    });

    it('returns local Quick Commands immediately while capability discovery is pending, then refreshes once resolved', async () => {
        const pending = deferred<SessionCapabilities>();
        mocks.machineDiscoverCapabilities.mockReturnValue(pending.promise);

        let latest!: ReturnType<typeof useNewSessionAutocomplete>;
        function Harness(props: HookProps) {
            latest = useNewSessionAutocomplete(props.machineId, props.directory, props.agent, undefined, props.repoKeys);
            return null;
        }

        const repoKeys = ['org/repo'];
        let renderer!: ReturnType<typeof create>;
        await act(async () => {
            renderer = create(React.createElement(Harness, { machineId: 'm1', directory: '/repo', agent: 'claude', repoKeys }));
        });

        const beforeDiscovery = await latest.suggestions('/rev');
        expect(beforeDiscovery).toEqual([{ key: 'quick-/rev', text: 'Quick Prompt', kind: 'quick-command' }]);
        expect(mocks.getNewSessionSuggestions).toHaveBeenLastCalledWith(null, 'claude', '/rev', { repoKeys });

        const previousSuggestionsFn = latest.suggestions;
        const caps = { slashCommands: ['release'], skills: [] } as unknown as SessionCapabilities;
        await act(async () => {
            pending.resolve(caps);
            await pending.promise;
        });

        // `suggestions` identity changes so useActiveSuggestions refreshes any open popup automatically
        expect(latest.suggestions).not.toBe(previousSuggestionsFn);
        const afterDiscovery = await latest.suggestions('/');
        expect(afterDiscovery).toEqual([
            { key: 'cmd-release', text: '/release' },
            { key: 'quick-/', text: 'Quick Prompt', kind: 'quick-command' },
        ]);
        expect(mocks.getNewSessionSuggestions).toHaveBeenLastCalledWith(caps, 'claude', '/', { repoKeys });

        // Switching directory immediately drops stale capabilities before the new discovery resolves
        const pendingNext = deferred<SessionCapabilities>();
        mocks.machineDiscoverCapabilities.mockReturnValue(pendingNext.promise);
        await act(async () => {
            renderer.update(React.createElement(Harness, { machineId: 'm1', directory: '/other', agent: 'claude', repoKeys }));
        });

        const afterSwitch = await latest.suggestions('/');
        expect(afterSwitch).toEqual([{ key: 'quick-/', text: 'Quick Prompt', kind: 'quick-command' }]);
        expect(mocks.getNewSessionSuggestions).toHaveBeenLastCalledWith(null, 'claude', '/', { repoKeys });

        await act(async () => {
            renderer.unmount();
        });
    });

    it('does not retry failed capability discovery on every keystroke', async () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        mocks.machineDiscoverCapabilities.mockRejectedValue(new Error('offline'));

        let latest!: ReturnType<typeof useNewSessionAutocomplete>;
        function Harness(props: HookProps) {
            latest = useNewSessionAutocomplete(props.machineId, props.directory, props.agent, undefined, props.repoKeys);
            return null;
        }

        let renderer!: ReturnType<typeof create>;
        await act(async () => {
            renderer = create(React.createElement(Harness, { machineId: 'm1', directory: '/repo', agent: 'claude' }));
            await Promise.resolve();
        });

        await latest.suggestions('/');
        await latest.suggestions('/r');
        await latest.suggestions('/rev');

        expect(mocks.machineDiscoverCapabilities).toHaveBeenCalledTimes(1);

        await act(async () => {
            renderer.unmount();
        });
        warnSpy.mockRestore();
    });
});
