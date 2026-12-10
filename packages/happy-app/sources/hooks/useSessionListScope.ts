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
import { useBotStore } from '@/sync/bots/botStore';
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
        return item && item.type === 'active-sessions' ? item.sessions : [];
    }, [data]);
    // Sessions cut off by their machine dropping stay on it, shown offline, until resumed or archived.
    // Filtered here rather than in a selector, which would rescan on every store change.
    // One being archived stays out, or a live one would pass through here on its way out.
    const allDisconnected = useDisconnectedSessions();
    const archivingIds = useArchivingSessionIds();
    const bots = useBotStore((s) => s.bots);
    const botHomeSessionIds = React.useMemo(() => {
        const ids = new Set<string>();
        for (const bot of Object.values(bots)) {
            if (bot.homeSessionId) ids.add(bot.homeSessionId);
        }
        return ids;
    }, [bots]);
    const disconnectedSessions = React.useMemo(
        () => allDisconnected.filter(session => !archivingIds[session.id] && !botHomeSessionIds.has(session.id)),
        [allDisconnected, archivingIds, botHomeSessionIds],
    );
    const machineSessions = React.useMemo(
        () => [...activeSessions, ...disconnectedSessions],
        [activeSessions, disconnectedSessions],
    );
    const groups = React.useMemo(
        () => buildSessionMachineGroups(machineSessions, machines, nameCache, machineOrder, {
            hideIdle: isTablet && hideIdleMachines,
            keepMachineId: persisted,
        }),
        [machineSessions, machines, nameCache, machineOrder, isTablet, hideIdleMachines, persisted],
    );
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
