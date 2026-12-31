// The session list's machine / sharing scope, shared by the list itself, the sidebar machine rail
// and the phone header's machine switcher. The selection is a persisted local setting, so every
// consumer reads and writes the same value and stays in step without prop drilling.
import * as React from 'react';
import { useShallow } from 'zustand/react/shallow';
import { storage, useDisconnectedSessions, useLocalSettingMutable, useSetting, type SessionListViewItem } from '@/sync/storage';
import type { Session } from '@/sync/storageTypes';
import { isMachineOnline } from '@/utils/machineUtils';
import { useIsTablet } from '@/utils/responsive';
import { useArchivingSessionIds } from '@/sync/archiveSessionFromApp';
import { useVisibleSessionListViewData, useSharedSessionListViewData, useSharedByMeSessionListViewData } from '@/hooks/useVisibleSessionListViewData';
import { buildSubsessionTree, type SubsessionTree } from '@/components/subsessionTree';
import {
    buildSessionMachineGroups,
    getSessionScopeDot,
    resolveSessionListScope,
    type SessionListSelection,
    type SessionMachineGroup,
    type SessionScopeDot,
} from '@/components/sessionListScope';

export function collectListSessions(items: SessionListViewItem[] | null): Session[] {
    const sessions: Session[] = [];
    if (!items) return sessions;
    for (const item of items) {
        if (item.type === 'active-sessions') sessions.push(...item.sessions);
        else if (item.type === 'session') sessions.push(item.session);
    }
    return sessions;
}

export type SessionListScope = {
    ready: boolean;
    data: SessionListViewItem[] | null;
    sharedData: SessionListViewItem[] | null;
    sharedByMeData: SessionListViewItem[] | null;
    // Active sessions of my own, across every machine.
    activeSessions: Session[];
    // My sessions cut off by their machine, still waiting to be resumed or archived.
    disconnectedSessions: Session[];
    // Each machine's sessions: the active ones, then the disconnected ones.
    groups: SessionMachineGroup[];
    // Shared subsession tree across `activeSessions` + `disconnectedSessions` so callers don't rebuild it.
    subsessionTree: SubsessionTree;
    // Whether any synced machine is online — unaffected by hideIdleMachines filtering `groups`.
    hasOnlineMachine: boolean;
    sharedSessions: Session[];
    sharedByMeSessions: Session[];
    hasShared: boolean;
    hasSharedByMe: boolean;
    sharedDot: SessionScopeDot;
    sharedByMeDot: SessionScopeDot;
    switchable: boolean;
    selection: SessionListSelection;
    setSelection: (selection: SessionListSelection) => void;
};

const EMPTY_SESSIONS: Session[] = [];

// Shared 1-entry caches across all mounted callers of `useSessionListScope` (`SidebarView`,
// `SidebarSearchRow`, `SessionsListWrapper`, `SessionsList`, `MainView`) so `buildSubsessionTree`
// and `buildSessionMachineGroups` run once per update instead of 5x in parallel.
let sharedMachineSessionsCache: {
    activeSessions: Session[];
    disconnectedSessions: Session[];
    machineSessions: Session[];
    subsessionTree: SubsessionTree;
} | null = null;

function getSharedSubsessionTree(activeSessions: Session[], disconnectedSessions: Session[]) {
    if (
        sharedMachineSessionsCache
        && sharedMachineSessionsCache.activeSessions === activeSessions
        && sharedMachineSessionsCache.disconnectedSessions === disconnectedSessions
    ) {
        return sharedMachineSessionsCache;
    }
    const machineSessions = [...activeSessions, ...disconnectedSessions];
    const subsessionTree = buildSubsessionTree(machineSessions);
    sharedMachineSessionsCache = {
        activeSessions,
        disconnectedSessions,
        machineSessions,
        subsessionTree,
    };
    return sharedMachineSessionsCache;
}

let sharedMachineGroupsCache: {
    machineSessions: Session[];
    machines: Record<string, import('@/sync/storageTypes').Machine>;
    nameCache: Record<string, string>;
    machineOrder: readonly string[];
    hideIdle: boolean;
    keepMachineId: string | null;
    groups: SessionMachineGroup[];
} | null = null;

export function useSessionListScope(): SessionListScope {
    const data = useVisibleSessionListViewData();
    const sharedData = useSharedSessionListViewData();
    const sharedByMeData = useSharedByMeSessionListViewData();
    // Every synced machine, offline ones included — useAllMachines() only returns the online ones.
    const machines = storage(useShallow((state) => state.machines));
    const [nameCache] = useLocalSettingMutable('machineNameCache');
    const machineOrder = useSetting('machineOrder');
    const hideIdleMachines = useSetting('hideIdleMachines');
    const [persisted, setPersisted] = useLocalSettingMutable('sessionListSelectedTab');
    // The sidebar layout (desktop / wide web / tablet) always shows the permanent machine rail and
    // is the only layout where hiding idle machines applies; the phone's on-demand switcher sheet
    // always lists every online machine.
    const isTablet = useIsTablet();

    const activeSessions = React.useMemo(() => {
        const item = data?.find(i => i.type === 'active-sessions');
        return item && item.type === 'active-sessions' ? item.sessions : EMPTY_SESSIONS;
    }, [data]);
    // Sessions cut off by their machine dropping stay on it, shown offline, until resumed or archived.
    // Filtered here rather than in a selector, which would rescan on every store change.
    // One being archived stays out, or a live one would pass through here on its way out.
    const allDisconnected = useDisconnectedSessions();
    const archivingIds = useArchivingSessionIds();
    const disconnectedSessions = React.useMemo(() => {
        if (allDisconnected.length === 0) return allDisconnected;
        let anyArchiving = false;
        for (let i = 0; i < allDisconnected.length; i++) {
            if (archivingIds[allDisconnected[i].id]) {
                anyArchiving = true;
                break;
            }
        }
        return anyArchiving ? allDisconnected.filter(session => !archivingIds[session.id]) : allDisconnected;
    }, [allDisconnected, archivingIds]);
    const { machineSessions, subsessionTree } = React.useMemo(
        () => getSharedSubsessionTree(activeSessions, disconnectedSessions),
        [activeSessions, disconnectedSessions],
    );
    const hideIdle = isTablet && hideIdleMachines;
    const groups = React.useMemo(() => {
        if (
            sharedMachineGroupsCache
            && sharedMachineGroupsCache.machineSessions === machineSessions
            && sharedMachineGroupsCache.machines === machines
            && sharedMachineGroupsCache.nameCache === nameCache
            && sharedMachineGroupsCache.machineOrder === machineOrder
            && sharedMachineGroupsCache.hideIdle === hideIdle
            && sharedMachineGroupsCache.keepMachineId === persisted
        ) {
            return sharedMachineGroupsCache.groups;
        }
        const computed = buildSessionMachineGroups(machineSessions, machines, nameCache, machineOrder, {
            hideIdle,
            keepMachineId: persisted,
            subsessionTree,
        });
        sharedMachineGroupsCache = {
            machineSessions,
            machines,
            nameCache,
            machineOrder,
            hideIdle,
            keepMachineId: persisted,
            groups: computed,
        };
        return computed;
    }, [machineSessions, machines, nameCache, machineOrder, hideIdle, persisted, subsessionTree]);
    const hasOnlineMachine = React.useMemo(
        () => Object.values(machines).some(isMachineOnline),
        [machines],
    );
    const sharedSessions = React.useMemo(() => collectListSessions(sharedData), [sharedData]);
    const sharedByMeSessions = React.useMemo(() => collectListSessions(sharedByMeData), [sharedByMeData]);
    const hasShared = sharedSessions.length > 0;
    const hasSharedByMe = sharedByMeSessions.length > 0;
    const ready = data !== null;

    const { switchable, selection } = resolveSessionListScope({
        selected: persisted,
        groups,
        hasShared,
        hasSharedByMe,
        ready,
        alwaysSwitchable: isTablet,
    });

    const setSelection = React.useCallback((next: SessionListSelection) => {
        setPersisted(next);
    }, [setPersisted]);

    const sharedDot = React.useMemo(() => getSessionScopeDot(sharedSessions), [sharedSessions]);
    const sharedByMeDot = React.useMemo(() => getSessionScopeDot(sharedByMeSessions), [sharedByMeSessions]);

    return {
        ready,
        data,
        sharedData,
        sharedByMeData,
        activeSessions,
        disconnectedSessions,
        groups,
        subsessionTree,
        hasOnlineMachine,
        sharedSessions,
        sharedByMeSessions,
        hasShared,
        hasSharedByMe,
        sharedDot,
        sharedByMeDot,
        switchable,
        selection,
        setSelection,
    };
}
