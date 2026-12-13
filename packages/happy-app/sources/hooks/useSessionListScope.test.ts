import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
// @ts-expect-error react-test-renderer does not ship types in this workspace.
import { create } from 'react-test-renderer';
import type { Machine, Session } from '@/sync/storageTypes';
import type { SessionListViewItem } from '@/sync/storage';

let isTablet = false;
let hideIdleMachines = false;
let selectedTab: string | null = 'all';
let machines: Record<string, Machine> = {};
let listData: SessionListViewItem[] | null = [];

vi.mock('@/utils/responsive', () => ({
    useIsTablet: () => isTablet,
}));

vi.mock('@/utils/sessionUtils', () => ({
    hasUnreadCompletion: () => false,
}));

vi.mock('@/sync/archiveSessionFromApp', () => ({
    useArchivingSessionIds: () => ({}),
}));

vi.mock('@/hooks/useVisibleSessionListViewData', () => ({
    useVisibleSessionListViewData: () => listData,
    useSharedSessionListViewData: () => [],
    useSharedByMeSessionListViewData: () => [],
}));

vi.mock('zustand/react/shallow', () => ({
    useShallow: (selector: any) => selector,
}));

vi.mock('@/sync/storage', () => ({
    storage: (selector: (state: { machines: Record<string, Machine> }) => unknown) => selector({ machines }),
    useDisconnectedSessions: () => [],
    useSetting: (key: string) => {
        if (key === 'hideIdleMachines') return hideIdleMachines;
        if (key === 'machineOrder') return [];
        return undefined;
    },
    useLocalSettingMutable: (key: string) => {
        if (key === 'machineNameCache') return [{}, vi.fn()];
        if (key === 'sessionListSelectedTab') return [selectedTab, (next: string | null) => { selectedTab = next; }];
        return [undefined, vi.fn()];
    },
}));

import { useSessionListScope, type SessionListScope } from './useSessionListScope';

const makeMachine = (id: string, active: boolean, displayName: string): Machine => ({
    id,
    seq: 1,
    createdAt: 0,
    updatedAt: 0,
    active,
    activeAt: 0,
    metadata: { host: displayName, displayName, platform: 'darwin', happyCliVersion: '1.0.0', happyHomeDir: '', homeDir: '' },
    metadataVersion: 1,
    daemonState: null,
    daemonStateVersion: 1,
});

const makeSession = (id: string, machineId: string): Session => ({
    id,
    seq: 1,
    createdAt: 0,
    updatedAt: 0,
    active: true,
    activeAt: 0,
    metadata: { path: '/repo', host: 'dev', machineId },
    metadataVersion: 1,
    agentState: null,
    agentStateVersion: 1,
    thinking: false,
    thinkingAt: 0,
    presence: 'online',
});

let latestScope: SessionListScope | null = null;
let renderer: ReturnType<typeof create> | null = null;

function Harness() {
    latestScope = useSessionListScope();
    return null;
}

function renderScope(): SessionListScope {
    act(() => {
        const element = React.createElement(Harness);
        if (renderer) renderer.update(element);
        else renderer = create(element);
    });
    return latestScope!;
}

beforeEach(() => {
    isTablet = false;
    hideIdleMachines = false;
    selectedTab = 'all';
    machines = {
        a: makeMachine('a', true, 'Alpha'),
        b: makeMachine('b', true, 'Beta'),
        c: makeMachine('c', false, 'Gamma'),
    };
    listData = [{ type: 'active-sessions', sessions: [makeSession('s1', 'a')] }];
});

afterEach(() => {
    act(() => renderer?.unmount());
    renderer = null;
    latestScope = null;
});

describe('useSessionListScope', () => {
    it('keeps idle online machines visible on phone even when hideIdleMachines is enabled', () => {
        isTablet = false;
        hideIdleMachines = true;

        const scope = renderScope();
        expect(scope.groups.map(g => g.id)).toEqual(['a', 'b']);
        expect(scope.switchable).toBe(true);
    });

    it('hides idle online machines on sidebar/tablet layout when hideIdleMachines is enabled', () => {
        isTablet = true;
        hideIdleMachines = true;

        const scope = renderScope();
        expect(scope.groups.map(g => g.id)).toEqual(['a']);
        expect(scope.switchable).toBe(true);
    });

    it('keeps a remote machine hidden under hideIdleMachines when it only hosts cross-machine subsessions', () => {
        isTablet = true;
        hideIdleMachines = true;
        listData = [{
            type: 'active-sessions',
            sessions: [
                makeSession('p1', 'a'),
                { ...makeSession('c1', 'b'), parentSessionId: 'p1', thinking: true },
            ],
        }];

        const scope = renderScope();
        expect(scope.groups.map(g => g.id)).toEqual(['a']);
        expect(scope.groups[0].sessions.map(s => s.id)).toEqual(['p1', 'c1']);
        expect(scope.groups[0].dot).toBe('thinking');
    });
});
