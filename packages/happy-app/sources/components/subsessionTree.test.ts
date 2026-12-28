import { describe, expect, it } from 'vitest';
import type { Session } from '@/sync/storageTypes';
import {
    buildSubsessionTree,
    collectArchivableDescendantSubsessions,
    collectDescendantSubsessions,
    collectUnreadDescendantSubsessions,
    getCollapsedSubsessionsIndicator,
    getNextSubsessionExpansion,
    getSubsessionExpandMenuOptions,
    getSubsessionExpansionForIndex,
    getSubsessionSliceLimits,
    hasArchivableDescendantSubsession,
    hasUnreadDescendantSubsession,
    isSubsessionIndexExpanded,
    NESTED_SUBSESSION_OVERFLOW_THRESHOLD,
    NESTED_SUBSESSION_VISIBLE_LIMIT,
    resolveEffectiveSubsessionExpansion,
    sliceVisibleSubsessions,
    SUBSESSION_EXPAND_BATCH_SIZE,
    SUBSESSION_EXPAND_MIN_REMAINING,
    SUBSESSION_OVERFLOW_THRESHOLD,
    SUBSESSION_VISIBLE_LIMIT,
    subtreeContainsSession,
    updateExpandedSubsessionBranches,
} from './subsessionTree';

function makeSession(overrides: Partial<Session> & { id: string }): Session {
    return {
        seq: 1,
        createdAt: 1000,
        updatedAt: 1000,
        active: true,
        activeAt: 1000,
        lastMessageAt: 1000,
        metadata: null,
        metadataVersion: 0,
        agentState: null,
        agentStateVersion: 0,
        thinking: false,
        thinkingAt: 0,
        presence: 'online',
        ...overrides,
    };
}

describe('subsessionTree', () => {
    it('nests direct children and depth-2 grandchildren under their parents while keeping orphans at root', () => {
        const parent = makeSession({ id: 'parent-1' });
        const child = makeSession({ id: 'child-1', parentSessionId: 'parent-1' });
        const grandchild = makeSession({
            id: 'grand-1',
            metadata: { path: '/repo', host: 'h', subsession: { parentSessionId: 'child-1', depth: 2, autoCallback: true } } as any,
        });
        const orphan = makeSession({ id: 'orphan-1', parentSessionId: 'archived-parent' });

        const tree = buildSubsessionTree([parent, child, grandchild, orphan]);
        expect(tree.rootSessions.map((s) => s.id)).toEqual(['parent-1', 'orphan-1']);
        expect(tree.childrenByParentId.get('parent-1')?.map((s) => s.id)).toEqual(['child-1']);
        expect(tree.childrenByParentId.get('child-1')?.map((s) => s.id)).toEqual(['grand-1']);
        expect(tree.nestedIds.has('child-1')).toBe(true);
        expect(tree.nestedIds.has('grand-1')).toBe(true);
        expect(tree.rootBySessionId.get('parent-1')?.id).toBe('parent-1');
        expect(tree.rootBySessionId.get('child-1')?.id).toBe('parent-1');
        expect(tree.rootBySessionId.get('grand-1')?.id).toBe('parent-1');
        expect(tree.rootBySessionId.get('orphan-1')?.id).toBe('orphan-1');
    });

    it('detects self, direct children, and grandchildren with subtreeContainsSession', () => {
        const parent = makeSession({ id: 'parent-1' });
        const child = makeSession({ id: 'child-1', parentSessionId: 'parent-1' });
        const grandchild = makeSession({ id: 'grand-1', parentSessionId: 'child-1' });
        const other = makeSession({ id: 'other-1' });
        const tree = buildSubsessionTree([parent, child, grandchild, other]);

        expect(subtreeContainsSession('parent-1', 'parent-1', tree.childrenByParentId)).toBe(true);
        expect(subtreeContainsSession('parent-1', 'child-1', tree.childrenByParentId)).toBe(true);
        expect(subtreeContainsSession('parent-1', 'grand-1', tree.childrenByParentId)).toBe(true);
        expect(subtreeContainsSession('parent-1', 'other-1', tree.childrenByParentId)).toBe(false);
        expect(subtreeContainsSession('child-1', 'parent-1', tree.childrenByParentId)).toBe(false);
        expect(subtreeContainsSession('parent-1', undefined, tree.childrenByParentId)).toBe(false);
    });

    it('sorts subsessions with awaiting-permission and thinking first, then active idle, then offline', () => {
        const parent = makeSession({ id: 'p' });
        const offline = makeSession({ id: 'offline', parentSessionId: 'p', active: false, lastMessageAt: 9999 });
        const idleOld = makeSession({ id: 'idle-old', parentSessionId: 'p', active: true, lastMessageAt: 2000 });
        const idleNew = makeSession({ id: 'idle-new', parentSessionId: 'p', active: true, lastMessageAt: 5000 });
        const thinking = makeSession({ id: 'thinking', parentSessionId: 'p', active: true, thinking: true, lastMessageAt: 1000 });
        const permission = makeSession({
            id: 'permission',
            parentSessionId: 'p',
            active: true,
            agentState: { requests: { r1: { tool: 'Bash', arguments: {}, createdAt: 100 } } },
            lastMessageAt: 500,
        });

        const tree = buildSubsessionTree([parent, offline, idleOld, idleNew, thinking, permission]);
        expect(tree.childrenByParentId.get('p')?.map((s) => s.id)).toEqual([
            'permission',
            'thinking',
            'idle-new',
            'idle-old',
            'offline',
        ]);
    });

    it('shows up to 5 direct subsessions without overflow toggle, and slices > 5 to 4 + more/collapse', () => {
        expect(SUBSESSION_OVERFLOW_THRESHOLD).toBe(5);
        expect(SUBSESSION_VISIBLE_LIMIT).toBe(4);
        const five = Array.from({ length: 5 }, (_, i) => makeSession({ id: `s-${i}` }));
        expect(sliceVisibleSubsessions(five, false)).toEqual({
            visible: five,
            hiddenCount: 0,
            hasOverflow: false,
            isExpanded: false,
        });

        const six = Array.from({ length: 6 }, (_, i) => makeSession({ id: `s-${i}` }));
        const collapsedSix = sliceVisibleSubsessions(six, false);
        expect(collapsedSix.visible.map((s) => s.id)).toEqual(['s-0', 's-1', 's-2', 's-3']);
        expect(collapsedSix.hiddenCount).toBe(2);
        expect(collapsedSix.hasOverflow).toBe(true);
        expect(collapsedSix.isExpanded).toBe(false);

        const expandedSix = sliceVisibleSubsessions(six, true);
        expect(expandedSix.visible).toHaveLength(6);
        expect(expandedSix.hiddenCount).toBe(0);
        expect(expandedSix.hasOverflow).toBe(true);
        expect(expandedSix.isExpanded).toBe(true);

        const seven = Array.from({ length: 7 }, (_, i) => makeSession({ id: `s-${i}` }));
        const collapsedSeven = sliceVisibleSubsessions(seven, false);
        expect(collapsedSeven.visible).toHaveLength(4);
        expect(collapsedSeven.hiddenCount).toBe(3);
        expect(collapsedSeven.hasOverflow).toBe(true);
        expect(collapsedSeven.isExpanded).toBe(false);
    });

    it('shows up to 2 nested (depth >= 2) subsessions without folding, and slices > 2 to 1 + more/collapse', () => {
        expect(NESTED_SUBSESSION_OVERFLOW_THRESHOLD).toBe(2);
        expect(NESTED_SUBSESSION_VISIBLE_LIMIT).toBe(1);
        expect(getSubsessionSliceLimits(1)).toEqual({ overflowThreshold: 5, collapsedVisibleLimit: 4 });
        expect(getSubsessionSliceLimits(2)).toEqual({ overflowThreshold: 2, collapsedVisibleLimit: 1 });
        expect(getSubsessionSliceLimits(3)).toEqual({ overflowThreshold: 2, collapsedVisibleLimit: 1 });

        const two = Array.from({ length: 2 }, (_, i) => makeSession({ id: `g-${i}` }));
        expect(sliceVisibleSubsessions(two, false, 2)).toEqual({
            visible: two,
            hiddenCount: 0,
            hasOverflow: false,
            isExpanded: false,
        });

        const three = Array.from({ length: 3 }, (_, i) => makeSession({ id: `g-${i}` }));
        const collapsedThree = sliceVisibleSubsessions(three, false, 2);
        expect(collapsedThree.visible.map((s) => s.id)).toEqual(['g-0']);
        expect(collapsedThree.hiddenCount).toBe(2);
        expect(collapsedThree.hasOverflow).toBe(true);
        expect(collapsedThree.isExpanded).toBe(false);

        const expandedThree = sliceVisibleSubsessions(three, true, 2);
        expect(expandedThree.visible).toHaveLength(3);
        expect(expandedThree.hiddenCount).toBe(0);
        expect(expandedThree.hasOverflow).toBe(true);
        expect(expandedThree.isExpanded).toBe(true);

        const six = Array.from({ length: 6 }, (_, i) => makeSession({ id: `gg-${i}` }));
        const collapsedDeep = sliceVisibleSubsessions(six, false, 3);
        expect(collapsedDeep.visible.map((s) => s.id)).toEqual(['gg-0']);
        expect(collapsedDeep.hiddenCount).toBe(5);
        expect(collapsedDeep.hasOverflow).toBe(true);
        expect(collapsedDeep.isExpanded).toBe(false);
    });

    it('expands in batches of 10 and expands all when <= 15 remain hidden (fewer than 6 left after +10)', () => {
        expect(SUBSESSION_EXPAND_BATCH_SIZE).toBe(10);
        expect(SUBSESSION_EXPAND_MIN_REMAINING).toBe(6);

        // Depth 1, 30 items: 4 -> 14 (16 hidden) -> 24 (6 hidden) -> 30 (all)
        const thirty = Array.from({ length: 30 }, (_, i) => makeSession({ id: `s-${i}` }));
        const step1 = getNextSubsessionExpansion(30, undefined, 1);
        expect(step1).toBe(10);
        const slice1 = sliceVisibleSubsessions(thirty, step1, 1);
        expect(slice1.visible).toHaveLength(14);
        expect(slice1.hiddenCount).toBe(16);
        expect(slice1.hasOverflow).toBe(true);
        expect(slice1.isExpanded).toBe(true);

        const step2 = getNextSubsessionExpansion(30, step1, 1);
        expect(step2).toBe(20);
        const slice2 = sliceVisibleSubsessions(thirty, step2, 1);
        expect(slice2.visible).toHaveLength(24);
        expect(slice2.hiddenCount).toBe(6);
        expect(slice2.hasOverflow).toBe(true);
        expect(slice2.isExpanded).toBe(true);

        const step3 = getNextSubsessionExpansion(30, step2, 1);
        expect(step3).toBe(true);
        const slice3 = sliceVisibleSubsessions(thirty, step3, 1);
        expect(slice3.visible).toHaveLength(30);
        expect(slice3.hiddenCount).toBe(0);
        expect(slice3.hasOverflow).toBe(true);
        expect(slice3.isExpanded).toBe(true);

        // Depth 1 boundary: 20 items (16 hidden) expands 10 leaving 6; 19 items (15 hidden) expands all
        expect(getNextSubsessionExpansion(20, undefined, 1)).toBe(10);
        expect(getNextSubsessionExpansion(20, 10, 1)).toBe(true);
        expect(getNextSubsessionExpansion(19, undefined, 1)).toBe(true);

        // Depth 1, 29 items (25 hidden): first click -> 10 (15 hidden), second click -> all
        expect(getNextSubsessionExpansion(29, undefined, 1)).toBe(10);
        expect(getNextSubsessionExpansion(29, 10, 1)).toBe(true);

        // Depth 2 boundary: 17 items (16 hidden) expands 10 leaving 6; 16 items (15 hidden) expands all
        expect(getNextSubsessionExpansion(17, undefined, 2)).toBe(10);
        expect(getNextSubsessionExpansion(17, 10, 2)).toBe(true);
        expect(getNextSubsessionExpansion(16, undefined, 2)).toBe(true);

        // Context menu options: >= 16 hidden shows "Expand 10" + "Expand all"; 1..15 hidden shows only "Expand all"
        expect(getSubsessionExpandMenuOptions(0)).toEqual({ batchCount: null, canExpandAll: false });
        expect(getSubsessionExpandMenuOptions(1)).toEqual({ batchCount: null, canExpandAll: true });
        expect(getSubsessionExpandMenuOptions(15)).toEqual({ batchCount: null, canExpandAll: true });
        expect(getSubsessionExpandMenuOptions(16)).toEqual({ batchCount: 10, canExpandAll: true });
        expect(getSubsessionExpandMenuOptions(26)).toEqual({ batchCount: 10, canExpandAll: true });

        // Partial numeric expansion gracefully clamps when children list shrinks
        const eight = Array.from({ length: 8 }, (_, i) => makeSession({ id: `s-${i}` }));
        const clamped = sliceVisibleSubsessions(eight, 10, 1);
        expect(clamped.visible).toHaveLength(8);
        expect(clamped.hiddenCount).toBe(0);
        expect(clamped.hasOverflow).toBe(true);
        expect(clamped.isExpanded).toBe(true);
    });

    it('computes batched auto-expansion for a selected overflow index and resolves effective expansion', () => {
        // Depth 1, 30 items (collapsed shows indices 0..3)
        expect(getSubsessionExpansionForIndex(30, 3, 1)).toBe(false);
        expect(getSubsessionExpansionForIndex(30, 4, 1)).toBe(10);  // reveals 0..13, 16 hidden
        expect(getSubsessionExpansionForIndex(30, 13, 1)).toBe(10); // reveals 0..13, 16 hidden
        expect(getSubsessionExpansionForIndex(30, 14, 1)).toBe(20); // reveals 0..23, 6 hidden
        expect(getSubsessionExpansionForIndex(30, 23, 1)).toBe(20); // reveals 0..23, 6 hidden
        expect(getSubsessionExpansionForIndex(30, 24, 1)).toBe(true); // would leave 0 (< 6)

        // Tail absorption: 29 items, index 14 needs 20 extra -> visible 24, remaining 5 (< 6) -> expand all
        expect(getSubsessionExpansionForIndex(29, 14, 1)).toBe(true);
        // 19 items, index 4 needs 10 extra -> visible 14, remaining 5 (< 6) -> expand all
        expect(getSubsessionExpansionForIndex(19, 4, 1)).toBe(true);

        // Depth 2, 17 items (collapsed shows index 0)
        expect(getSubsessionExpansionForIndex(17, 0, 2)).toBe(false);
        expect(getSubsessionExpansionForIndex(17, 1, 2)).toBe(10); // reveals 0..10, 6 hidden
        expect(getSubsessionExpansionForIndex(16, 1, 2)).toBe(true); // 5 hidden (< 6) -> expand all

        expect(isSubsessionIndexExpanded(undefined, 3, 1)).toBe(true);
        expect(isSubsessionIndexExpanded(undefined, 4, 1)).toBe(false);
        expect(isSubsessionIndexExpanded(10, 13, 1)).toBe(true);
        expect(isSubsessionIndexExpanded(10, 14, 1)).toBe(false);
        expect(isSubsessionIndexExpanded(true, 29, 1)).toBe(true);

        expect(resolveEffectiveSubsessionExpansion(undefined, null)).toBe(false);
        expect(resolveEffectiveSubsessionExpansion(false, 10)).toBe(10);
        expect(resolveEffectiveSubsessionExpansion(10, 20)).toBe(20);
        expect(resolveEffectiveSubsessionExpansion(20, 10)).toBe(20);
        expect(resolveEffectiveSubsessionExpansion(10, true)).toBe(true);
        expect(resolveEffectiveSubsessionExpansion(true, 10)).toBe(true);
    });

    it('updates persisted expandedSubsessionBranches map cleanly for partial expand, full expand, and collapse', () => {
        const partial = updateExpandedSubsessionBranches({}, 'parent-1', 10);
        expect(partial).toEqual({ 'parent-1': 10 });

        const expandedMore = updateExpandedSubsessionBranches(partial, 'parent-1', 20);
        expect(expandedMore).toEqual({ 'parent-1': 20 });

        const expandedAll = updateExpandedSubsessionBranches(expandedMore, 'parent-1', true);
        expect(expandedAll).toEqual({ 'parent-1': true });

        const expandedChild = updateExpandedSubsessionBranches(expandedAll, 'child-1', 10);
        expect(expandedChild).toEqual({ 'parent-1': true, 'child-1': 10 });

        // Collapsing normally removes the entry to keep local settings compact
        const collapsedNormal = updateExpandedSubsessionBranches(expandedChild, 'parent-1', false, false);
        expect(collapsedNormal).toEqual({ 'child-1': 10 });

        // Collapsing while an overflowed descendant is selected preserves explicit false
        const collapsedExplicit = updateExpandedSubsessionBranches(collapsedNormal, 'child-1', false, true);
        expect(collapsedExplicit).toEqual({ 'child-1': false });
    });

    it('collects descendant subsessions recursively for parent archive cascade', () => {
        const sessions = {
            p: makeSession({ id: 'p' }),
            c1: makeSession({ id: 'c1', parentSessionId: 'p' }),
            c2: makeSession({ id: 'c2', parentSessionId: 'p', active: false }),
            g1: makeSession({ id: 'g1', parentSessionId: 'c1' }),
            other: makeSession({ id: 'other' }),
        };
        const descendants = collectDescendantSubsessions('p', sessions);
        expect(descendants.map((s) => s.id).sort()).toEqual(['c1', 'c2', 'g1']);
    });

    it('collects both live and offline unarchived descendants while skipping archived and shared ones', () => {
        const sessions = {
            p: makeSession({ id: 'p' }),
            liveChild: makeSession({ id: 'live-child', parentSessionId: 'p', active: true }),
            offlineUnarchived: makeSession({
                id: 'offline-unarchived',
                parentSessionId: 'p',
                active: false,
                metadata: { path: '/repo', host: 'h', machineId: 'm1' } as any,
            }),
            archivedChild: makeSession({
                id: 'archived-child',
                parentSessionId: 'p',
                active: false,
                metadata: { path: '/repo', host: 'h', machineId: 'm1', lifecycleState: 'archived' } as any,
            }),
            serverArchivedSubsession: makeSession({
                id: 'server-archived-sub',
                parentSessionId: 'p',
                active: false,
                subsessionStatus: 'archived',
                metadata: { path: '/repo', host: 'h', machineId: 'm1', lifecycleState: 'running' } as any,
            }),
            grandchildUnderArchived: makeSession({
                id: 'grandchild-under-archived',
                parentSessionId: 'archived-child',
                active: false,
                metadata: { path: '/repo', host: 'h', machineId: 'm2' } as any,
            }),
            sharedChild: makeSession({
                id: 'shared-child',
                parentSessionId: 'p',
                active: true,
                accessLevel: 'view',
            }),
            offlineNoMachine: makeSession({
                id: 'offline-no-machine',
                parentSessionId: 'p',
                active: false,
                metadata: null,
            }),
        };

        const archivable = collectArchivableDescendantSubsessions('p', sessions);
        expect(archivable.map((s) => s.id).sort()).toEqual([
            'grandchild-under-archived',
            'live-child',
            'offline-unarchived',
        ]);
        expect(hasArchivableDescendantSubsession('p', sessions)).toBe(true);
        expect(hasArchivableDescendantSubsession('archived-child', sessions)).toBe(true);
        expect(hasArchivableDescendantSubsession('live-child', sessions)).toBe(false);
    });

    it('detects archivable grandchildren through archived direct children and handles cycles safely', () => {
        const archivedOnly = {
            p: makeSession({ id: 'p' }),
            archivedChild: makeSession({
                id: 'archived-child',
                parentSessionId: 'p',
                active: false,
                metadata: { path: '/repo', host: 'h', machineId: 'm1', lifecycleState: 'archived' } as any,
            }),
            sharedChild: makeSession({
                id: 'shared-child',
                parentSessionId: 'p',
                active: true,
                accessLevel: 'view',
            }),
            offlineNoMachine: makeSession({
                id: 'offline-no-machine',
                parentSessionId: 'p',
                active: false,
                metadata: null,
            }),
        };
        expect(hasArchivableDescendantSubsession('p', archivedOnly)).toBe(false);

        const deepOnly = {
            ...archivedOnly,
            grandchild: makeSession({
                id: 'grandchild',
                parentSessionId: 'archived-child',
                active: true,
            }),
        };
        expect(hasArchivableDescendantSubsession('p', deepOnly)).toBe(true);

        const cyclicArchived = {
            p: makeSession({ id: 'p', parentSessionId: 'c2' }),
            c1: makeSession({
                id: 'c1',
                parentSessionId: 'p',
                active: false,
                metadata: { path: '/repo', host: 'h', machineId: 'm1', lifecycleState: 'archived' } as any,
            }),
            c2: makeSession({
                id: 'c2',
                parentSessionId: 'c1',
                active: false,
                metadata: { path: '/repo', host: 'h', machineId: 'm1', lifecycleState: 'archived' } as any,
            }),
        };
        expect(hasArchivableDescendantSubsession('p', cyclicArchived)).toBe(false);
    });

    it('collects only descendant subsessions with a visible unread completion dot', () => {
        const now = 1_000_000;
        const sessions = {
            p: makeSession({
                id: 'p',
                agentState: { taskCompleted: now - 1_000 },
            }),
            unreadDirect: makeSession({
                id: 'unread-direct',
                parentSessionId: 'p',
                agentState: { taskCompleted: now - 2_000 },
            }),
            readDirect: makeSession({
                id: 'read-direct',
                parentSessionId: 'p',
                agentState: { taskCompleted: now - 5_000 },
            }),
            thinkingDirect: makeSession({
                id: 'thinking-direct',
                parentSessionId: 'p',
                thinking: true,
                agentState: { taskCompleted: now - 2_000 },
            }),
            unreadGrandchild: makeSession({
                id: 'unread-grandchild',
                parentSessionId: 'read-direct',
                agentState: { taskCompleted: now - 3_000 },
            }),
            inactiveChild: makeSession({
                id: 'inactive-child',
                parentSessionId: 'p',
                active: false,
                agentState: { taskCompleted: now - 2_000 },
            }),
            unrelatedUnread: makeSession({
                id: 'unrelated-unread',
                agentState: { taskCompleted: now - 1_000 },
            }),
        };
        const viewed: Record<string, number> = {
            'read-direct': now - 1_000,
        };

        const unread = collectUnreadDescendantSubsessions('p', sessions, (id) => viewed[id] ?? 0, now);
        expect(unread.map((s) => s.id).sort()).toEqual(['unread-direct', 'unread-grandchild']);
        expect(hasUnreadDescendantSubsession('p', sessions, (id) => viewed[id] ?? 0, now)).toBe(true);
        expect(hasUnreadDescendantSubsession('read-direct', sessions, (id) => viewed[id] ?? 0, now)).toBe(true);
        expect(hasUnreadDescendantSubsession('unrelated-unread', sessions, (id) => viewed[id] ?? 0, now)).toBe(false);

        const allViewed: Record<string, number> = {
            ...viewed,
            'unread-direct': now,
            'unread-grandchild': now,
        };
        expect(hasUnreadDescendantSubsession('p', sessions, (id) => allViewed[id] ?? 0, now)).toBe(false);
    });

    it('detects unread grandchildren when all direct children are read and handles cycles safely', () => {
        const now = 1_000_000;
        const sessions = {
            p: makeSession({ id: 'p', parentSessionId: 'cycle-leaf' }),
            c1: makeSession({ id: 'c1', parentSessionId: 'p', agentState: { taskCompleted: now - 5_000 } }),
            gc: makeSession({ id: 'gc', parentSessionId: 'c1', agentState: { taskCompleted: now - 1_000 } }),
            cycleLeaf: makeSession({ id: 'cycle-leaf', parentSessionId: 'gc' }),
        };
        const viewed: Record<string, number> = { c1: now };

        expect(hasUnreadDescendantSubsession('p', sessions, (id) => viewed[id] ?? 0, now)).toBe(true);
        expect(hasUnreadDescendantSubsession('p', sessions, () => now, now)).toBe(false);
    });

    it('computes collapsed subsession indicator with priority permission_required > working > unread > null', () => {
        const now = 1_000_000;
        const readChild = makeSession({
            id: 'read-child',
            parentSessionId: 'p',
            agentState: { taskCompleted: now - 5_000 },
        });
        const unreadChild = makeSession({
            id: 'unread-child',
            parentSessionId: 'p',
            agentState: { taskCompleted: now - 2_000 },
        });
        const workingChild = makeSession({
            id: 'working-child',
            parentSessionId: 'p',
            thinking: true,
        });
        const awaitingChild = makeSession({
            id: 'awaiting-child',
            parentSessionId: 'p',
            awaitingResponseSince: now - 5_000,
        });
        const permissionChild = makeSession({
            id: 'permission-child',
            parentSessionId: 'p',
            agentState: { requests: { r1: { tool: 'Bash', arguments: {} } } },
        });
        const offlineBusy = makeSession({
            id: 'offline-busy',
            parentSessionId: 'p',
            presence: 1000,
            thinking: true,
            agentState: { requests: { r2: { tool: 'Bash', arguments: {} } } },
        });
        const viewed: Record<string, number> = { 'read-child': now };
        const getViewed = (id: string) => viewed[id] ?? 0;

        expect(getCollapsedSubsessionsIndicator([], undefined, getViewed, now)).toBe(null);
        expect(getCollapsedSubsessionsIndicator([readChild, offlineBusy], undefined, getViewed, now)).toBe(null);
        expect(getCollapsedSubsessionsIndicator([readChild, unreadChild], undefined, getViewed, now)).toBe('unread');
        expect(getCollapsedSubsessionsIndicator([unreadChild, workingChild], undefined, getViewed, now)).toBe('working');
        expect(getCollapsedSubsessionsIndicator([unreadChild, awaitingChild], undefined, getViewed, now)).toBe('working');
        expect(getCollapsedSubsessionsIndicator([unreadChild, workingChild, permissionChild], undefined, getViewed, now)).toBe('permission_required');
    });

    it('bubbles up indicators from grandchildren of hidden subsessions and handles cycles safely', () => {
        const now = 1_000_000;
        const readChild = makeSession({
            id: 'read-child',
            parentSessionId: 'p',
            agentState: { taskCompleted: now - 5_000 },
        });
        const unreadGrandchild = makeSession({
            id: 'unread-gc',
            parentSessionId: 'read-child',
            agentState: { taskCompleted: now - 1_000 },
        });
        const workingGrandchild = makeSession({
            id: 'working-gc',
            parentSessionId: 'read-child',
            thinking: true,
        });
        const permissionGrandchild = makeSession({
            id: 'perm-gc',
            parentSessionId: 'unread-gc',
            agentState: { requests: { r1: { tool: 'Edit', arguments: {} } } },
        });
        const viewed: Record<string, number> = { 'read-child': now };
        const getViewed = (id: string) => viewed[id] ?? 0;

        const mapUnread = new Map<string, Session[]>([
            ['read-child', [unreadGrandchild]],
            ['unread-gc', [readChild]], // cycle back to read-child
        ]);
        expect(getCollapsedSubsessionsIndicator([readChild], mapUnread, getViewed, now)).toBe('unread');

        const mapWorking = new Map<string, Session[]>([
            ['read-child', [unreadGrandchild, workingGrandchild]],
        ]);
        expect(getCollapsedSubsessionsIndicator([readChild], mapWorking, getViewed, now)).toBe('working');

        const mapPermission = new Map<string, Session[]>([
            ['read-child', [unreadGrandchild, workingGrandchild]],
            ['unread-gc', [permissionGrandchild]],
        ]);
        expect(getCollapsedSubsessionsIndicator([readChild], mapPermission, getViewed, now)).toBe('permission_required');
    });
});
