import { useSyncExternalStore } from 'react';

export interface NewSessionMcpDraft {
    dootaskEnabled: boolean;
    githubEnabled: boolean;
    enabledCustomIds: string[];
    dootaskLocked: boolean;
}

let draft: NewSessionMcpDraft = {
    dootaskEnabled: false,
    githubEnabled: false,
    enabledCustomIds: [],
    dootaskLocked: false,
};

const listeners = new Set<() => void>();

function emit() {
    listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

function getSnapshot(): NewSessionMcpDraft {
    return draft;
}

export function initNewSessionMcpDraft(next: NewSessionMcpDraft): void {
    draft = {
        dootaskEnabled: next.dootaskEnabled,
        githubEnabled: next.githubEnabled,
        enabledCustomIds: [...next.enabledCustomIds],
        dootaskLocked: next.dootaskLocked,
    };
    emit();
}

export function setNewSessionMcpDooTaskLocked(locked: boolean): void {
    if (draft.dootaskLocked === locked) return;
    draft = { ...draft, dootaskLocked: locked };
    emit();
}

export function setNewSessionMcpDooTask(enabled: boolean): void {
    if (draft.dootaskEnabled === enabled) return;
    draft = { ...draft, dootaskEnabled: enabled };
    emit();
}

export function setNewSessionMcpGitHub(enabled: boolean): void {
    if (draft.githubEnabled === enabled) return;
    draft = { ...draft, githubEnabled: enabled };
    emit();
}

export function toggleNewSessionCustomMcp(id: string, enabled: boolean): void {
    const exists = draft.enabledCustomIds.includes(id);
    if (enabled && exists) return;
    if (!enabled && !exists) return;
    draft = {
        ...draft,
        enabledCustomIds: enabled
            ? [...draft.enabledCustomIds, id]
            : draft.enabledCustomIds.filter((item) => item !== id),
    };
    emit();
}

export function useNewSessionMcpDraft(): NewSessionMcpDraft {
    return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
