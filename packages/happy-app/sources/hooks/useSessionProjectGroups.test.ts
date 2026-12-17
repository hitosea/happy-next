import { describe, expect, it, vi } from 'vitest';

vi.mock('@/sync/storage', () => ({
    storage: vi.fn(),
    useLocalSettingMutable: vi.fn(),
    useSetting: vi.fn(),
}));

vi.mock('@/text', () => ({
    t: (key: string) => key,
}));

vi.mock('./useSessionProjectLabel', () => ({
    useSessionProjectLabels: vi.fn(),
}));

vi.mock('@/utils/sessionUtils', () => ({
    hasUnreadCompletion: () => false,
}));

import { sortSessionProjectGroups, type SessionProjectGroup } from './useSessionProjectGroups';

function makeGroup({
    path,
    name,
    machineId,
    machineName,
}: {
    path: string;
    name: string;
    machineId: string;
    machineName: string;
}): SessionProjectGroup {
    return {
        path,
        collapseKey: `${machineId}:${path}`,
        label: { name },
        machines: new Map([[machineId, { machine: null, machineName, sessions: [] }]]),
        sessions: [],
    };
}

describe('sortSessionProjectGroups', () => {
    it('sorts by project name then path when byMachine is false', () => {
        const groups = [
            makeGroup({ path: '/b', name: 'beta', machineId: 'm1', machineName: 'Alpha' }),
            makeGroup({ path: '/a', name: 'Alpha', machineId: 'm2', machineName: 'Zeta' }),
        ];

        const sorted = sortSessionProjectGroups(groups, { byMachine: false, machineOrder: ['m1', 'm2'] });
        expect(sorted.map((g) => `${g.label.name}@${g.machines.keys().next().value}`)).toEqual([
            'Alpha@m2',
            'beta@m1',
        ]);
    });

    it('sorts by machineOrder, then unlisted machine name, then project name when byMachine is true', () => {
        const groups = [
            makeGroup({ path: '/alpha', name: 'alpha', machineId: 'm-unlisted-z', machineName: 'Zeta' }),
            makeGroup({ path: '/zeta', name: 'zeta', machineId: 'm-second', machineName: 'Alpha' }),
            makeGroup({ path: '/beta', name: 'beta', machineId: 'm-first', machineName: 'Gamma' }),
            makeGroup({ path: '/app', name: 'app', machineId: 'm-first', machineName: 'Gamma' }),
            makeGroup({ path: '/core', name: 'core', machineId: 'm-unlisted-b', machineName: 'Beta' }),
        ];

        const sorted = sortSessionProjectGroups(groups, {
            byMachine: true,
            machineOrder: ['m-first', 'm-second'],
            unknownMachineKey: 'Unknown',
        });

        expect(sorted.map((g) => `${g.machines.keys().next().value}:${g.label.name}`)).toEqual([
            'm-first:app',
            'm-first:beta',
            'm-second:zeta',
            'm-unlisted-b:core',
            'm-unlisted-z:alpha',
        ]);
    });

    it('always places unknown-machine projects after known machines when byMachine is true', () => {
        const groups = [
            makeGroup({ path: '/aaa', name: 'aaa', machineId: 'Unknown', machineName: '<Unknown>' }),
            makeGroup({ path: '/zzz', name: 'zzz', machineId: 'm1', machineName: 'Work' }),
        ];

        const sorted = sortSessionProjectGroups(groups, {
            byMachine: true,
            machineOrder: [],
            unknownMachineKey: 'Unknown',
        });

        expect(sorted.map((g) => g.machines.keys().next().value)).toEqual(['m1', 'Unknown']);
    });

    it('keeps projects of two different machines with the same display name grouped by machine id', () => {
        const groups = [
            makeGroup({ path: '/a', name: 'a', machineId: 'm2', machineName: 'Dev' }),
            makeGroup({ path: '/b', name: 'b', machineId: 'm1', machineName: 'Dev' }),
            makeGroup({ path: '/c', name: 'c', machineId: 'm2', machineName: 'Dev' }),
            makeGroup({ path: '/d', name: 'd', machineId: 'm1', machineName: 'Dev' }),
        ];

        const sorted = sortSessionProjectGroups(groups, { byMachine: true });
        expect(sorted.map((g) => `${g.machines.keys().next().value}:${g.label.name}`)).toEqual([
            'm1:b',
            'm1:d',
            'm2:a',
            'm2:c',
        ]);
    });
});
