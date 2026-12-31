import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
// @ts-expect-error react-test-renderer does not ship types in this workspace.
import { create } from 'react-test-renderer';
import type { ActionMenuItem } from '@/components/ActionMenu';
import type { SessionListScope } from './useSessionListScope';

const push = vi.fn();
let socketStatus: { status: 'disconnected' | 'connecting' | 'connected' | 'error' } = { status: 'connected' };

vi.mock('expo-router', () => ({
    useRouter: () => ({ push }),
}));

vi.mock('@/sync/storage', () => ({
    useSocketStatus: () => socketStatus,
}));

vi.mock('@/text', () => ({
    t: (key: string) => key,
}));

import { useSessionsCreateItems } from './useSessionsCreateItems';

let items: ActionMenuItem[] = [];
let renderer: ReturnType<typeof create> | null = null;

function makeScope(overrides: Partial<SessionListScope> = {}): SessionListScope {
    return {
        ready: true,
        data: [],
        sharedData: [],
        sharedByMeData: [],
        activeSessions: [],
        disconnectedSessions: [],
        groups: [],
        subsessionTree: {
            rootSessions: [],
            childrenByParentId: new Map(),
            nestedIds: new Set(),
            rootBySessionId: new Map(),
        },
        hasOnlineMachine: false,
        sharedSessions: [],
        sharedByMeSessions: [],
        hasShared: false,
        hasSharedByMe: false,
        sharedDot: 'none',
        sharedByMeDot: 'none',
        switchable: false,
        selection: 'all',
        setSelection: vi.fn(),
        ...overrides,
    };
}

function Harness({ scope, onAddMachine }: { scope: SessionListScope; onAddMachine: () => void }) {
    items = useSessionsCreateItems(scope, onAddMachine);
    return null;
}

function render(scope: SessionListScope, onAddMachine = vi.fn()) {
    act(() => {
        const element = React.createElement(Harness, { scope, onAddMachine });
        if (renderer) renderer.update(element);
        else renderer = create(element);
    });
    return items;
}

beforeEach(() => {
    push.mockReset();
    socketStatus = { status: 'connected' };
});

afterEach(() => {
    act(() => renderer?.unmount());
    renderer = null;
});

describe('useSessionsCreateItems', () => {
    it('keeps new session enabled when online machines are hidden from groups (e.g. hideIdleMachines with no sessions)', () => {
        const [newSession] = render(makeScope({
            groups: [],
            hasOnlineMachine: true,
            selection: 'all',
        }));

        expect(newSession.disabled).toBe(false);
        newSession.onPress();
        expect(push).toHaveBeenCalledWith('/new');
    });

    it('disables new session when no machine is online or the socket is disconnected', () => {
        const [noOnline] = render(makeScope({ groups: [], hasOnlineMachine: false }));
        expect(noOnline.disabled).toBe(true);

        socketStatus = { status: 'disconnected' };
        const [disconnected] = render(makeScope({ groups: [], hasOnlineMachine: true }));
        expect(disconnected.disabled).toBe(true);
    });

    it('preselects the currently viewed online machine when starting a new session', () => {
        const [newSession] = render(makeScope({
            groups: [{ id: 'm-1', name: 'Mac mini', online: true, unknown: false, sessions: [], dot: 'none' }],
            hasOnlineMachine: true,
            selection: 'm-1',
        }));

        expect(newSession.disabled).toBe(false);
        newSession.onPress();
        expect(push).toHaveBeenCalledWith('/new?machineId=m-1');
    });

    it('falls back to /new without machineId when the selected machine is offline but another is online', () => {
        const [newSession] = render(makeScope({
            groups: [{ id: 'm-off', name: 'Old Mac', online: false, unknown: false, sessions: [], dot: 'none' }],
            hasOnlineMachine: true,
            selection: 'm-off',
        }));

        expect(newSession.disabled).toBe(false);
        newSession.onPress();
        expect(push).toHaveBeenCalledWith('/new');
    });
});
