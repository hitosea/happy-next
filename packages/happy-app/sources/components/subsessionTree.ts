import type { Session } from '@/sync/storageTypes';
import { hasVisibleUnreadCompletionSince } from '@/utils/sessionAttention';
import { compareSessionsByLastMessage } from '@/utils/sessionLastMessageAt';
import { isSessionArchived } from '@/utils/sessionLifecycle';

/**
 * For direct (depth 1) subsessions, up to 5 are shown inline without folding;
 * once there are more than 5 (6+), show the top 4 plus the "More (N)" toggle so the
 * collapsed section occupies at most 5 rows total.
 * Subsession trees are always expanded (no fold/collapse toggle on the parent row).
 */
export const SUBSESSION_OVERFLOW_THRESHOLD = 5;
export const SUBSESSION_VISIBLE_LIMIT = 4;

/**
 * For nested subsessions (depth >= 2, e.g. grandchildren), up to 2 are shown inline without
 * folding; once there are more than 2 (3+), show the top 1 plus the "More (N)" toggle so the
 * collapsed section occupies at most 2 rows total.
 */
export const NESTED_SUBSESSION_OVERFLOW_THRESHOLD = 2;
export const NESTED_SUBSESSION_VISIBLE_LIMIT = 1;

export interface SubsessionSliceLimits {
    /** Maximum children shown inline without triggering the overflow toggle. */
    overflowThreshold: number;
    /** Number of children shown when collapsed and count exceeds `overflowThreshold`. */
    collapsedVisibleLimit: number;
}

export function getSubsessionSliceLimits(depth: number = 1): SubsessionSliceLimits {
    if (depth >= 2) {
        return {
            overflowThreshold: NESTED_SUBSESSION_OVERFLOW_THRESHOLD,
            collapsedVisibleLimit: NESTED_SUBSESSION_VISIBLE_LIMIT,
        };
    }
    return {
        overflowThreshold: SUBSESSION_OVERFLOW_THRESHOLD,
        collapsedVisibleLimit: SUBSESSION_VISIBLE_LIMIT,
    };
}

export function getSessionParentId(session: Session): string | null {
    const raw = session.metadata?.subsession?.parentSessionId ?? session.parentSessionId ?? null;
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed === session.id) return null;
    return trimmed;
}

export function isSubsessionAwaitingPermission(session: Session): boolean {
    if (!session.active) return false;
    return Object.keys(session.agentState?.requests ?? {}).length > 0;
}

export function isSubsessionBusy(session: Session): boolean {
    if (!session.active) return false;
    return Boolean(session.thinking) || isSubsessionAwaitingPermission(session);
}

/**
 * Priority order for subsessions under a parent:
 * 1. Active & awaiting permission approval
 * 2. Active & thinking/running
 * 3. Active & idle
 * 4. Offline / disconnected
 * Tie-breaker within each tier: newest message / activity first.
 */
function subsessionSortTier(session: Session): number {
    if (isSubsessionAwaitingPermission(session)) return 0;
    if (session.active && session.thinking) return 1;
    if (session.active) return 2;
    return 3;
}

export function compareSubsessions(a: Session, b: Session): number {
    const tierDiff = subsessionSortTier(a) - subsessionSortTier(b);
    if (tierDiff !== 0) return tierDiff;
    return compareSessionsByLastMessage(a, b);
}

export interface SubsessionTree {
    /** Sessions that do not have a visible parent in this scope (rendered at top level). */
    rootSessions: Session[];
    /** Direct children keyed by parentSessionId, sorted with active/attention-needed first. */
    childrenByParentId: Map<string, Session[]>;
    /** IDs of all sessions nested under a visible parent in this tree. */
    nestedIds: Set<string>;
    /** Maps each visible session ID to its top-level visible root ancestor session (self for roots). */
    rootBySessionId: Map<string, Session>;
}

/**
 * Partitions a list of visible sessions into root sessions + parent->children map.
 * Any child whose parent is NOT present in `visibleSessions` stays at root level so it is never hidden.
 * Guards against cycles defensively.
 */
export function buildSubsessionTree(visibleSessions: readonly Session[]): SubsessionTree {
    const byId = new Map<string, Session>();
    for (const s of visibleSessions) {
        byId.set(s.id, s);
    }

    // Resolve each session's effective parent only if it exists in `byId` and does not form a cycle
    const effectiveParent = new Map<string, string>();
    for (const s of visibleSessions) {
        const directParentId = getSessionParentId(s);
        if (!directParentId || !byId.has(directParentId)) continue;

        // Walk up to ensure no cycle
        const seen = new Set<string>([s.id]);
        let cursor: string | null = directParentId;
        let hasCycle = false;
        while (cursor) {
            if (seen.has(cursor)) {
                hasCycle = true;
                break;
            }
            seen.add(cursor);
            const parentSession = byId.get(cursor);
            cursor = parentSession ? getSessionParentId(parentSession) : null;
            if (cursor && !byId.has(cursor)) break;
        }
        if (!hasCycle) {
            effectiveParent.set(s.id, directParentId);
        }
    }

    const childrenByParentId = new Map<string, Session[]>();
    const rootSessions: Session[] = [];
    const nestedIds = new Set<string>();
    const rootBySessionId = new Map<string, Session>();

    for (const s of visibleSessions) {
        const parentId = effectiveParent.get(s.id);
        if (parentId) {
            nestedIds.add(s.id);
            const bucket = childrenByParentId.get(parentId);
            if (bucket) bucket.push(s);
            else childrenByParentId.set(parentId, [s]);
        } else {
            rootSessions.push(s);
        }

        let rootId = s.id;
        while (effectiveParent.has(rootId)) {
            rootId = effectiveParent.get(rootId)!;
        }
        rootBySessionId.set(s.id, byId.get(rootId) ?? s);
    }

    for (const [parentId, bucket] of childrenByParentId.entries()) {
        bucket.sort(compareSubsessions);
        childrenByParentId.set(parentId, bucket);
    }

    return { rootSessions, childrenByParentId, nestedIds, rootBySessionId };
}

/**
 * Returns true if `targetSessionId` is `sessionId` itself or any descendant of `sessionId`
 * in `childrenByParentId`.
 */
export function subtreeContainsSession(
    sessionId: string,
    targetSessionId: string | undefined,
    childrenByParentId: ReadonlyMap<string, Session[]> | undefined,
): boolean {
    if (!targetSessionId) return false;
    if (sessionId === targetSessionId) return true;
    if (!childrenByParentId) return false;

    const visited = new Set<string>([sessionId]);
    const queue = [sessionId];
    while (queue.length > 0) {
        const current = queue.shift()!;
        const children = childrenByParentId.get(current);
        if (!children) continue;
        for (const child of children) {
            if (child.id === targetSessionId) return true;
            if (!visited.has(child.id)) {
                visited.add(child.id);
                queue.push(child.id);
            }
        }
    }
    return false;
}

export interface SubsessionSlice {
    visible: Session[];
    hiddenCount: number;
    hasOverflow: boolean;
}

/**
 * Slices a parent's subsessions according to its nesting depth:
 * - depth 1: <= 5 shows all; > 5 (6+) shows 4 + More (N) / Show less
 * - depth >= 2: <= 2 shows all; > 2 (3+) shows 1 + More (N) / Show less
 */
export function sliceVisibleSubsessions(
    children: readonly Session[],
    expanded: boolean,
    depth: number = 1,
): SubsessionSlice {
    const { overflowThreshold, collapsedVisibleLimit } = getSubsessionSliceLimits(depth);
    if (children.length <= overflowThreshold) {
        return {
            visible: [...children],
            hiddenCount: 0,
            hasOverflow: false,
        };
    }
    if (expanded) {
        return {
            visible: [...children],
            hiddenCount: 0,
            hasOverflow: true,
        };
    }
    return {
        visible: children.slice(0, collapsedVisibleLimit),
        hiddenCount: children.length - collapsedVisibleLimit,
        hasOverflow: true,
    };
}

export function updateExpandedSubsessionBranches(
    current: Readonly<Record<string, boolean>>,
    parentSessionId: string,
    nextExpanded: boolean,
    preserveExplicitCollapse: boolean = false,
): Record<string, boolean> {
    const next = { ...current };
    if (nextExpanded) {
        next[parentSessionId] = true;
    } else if (preserveExplicitCollapse) {
        next[parentSessionId] = false;
    } else {
        delete next[parentSessionId];
    }
    return next;
}

const directChildrenIndexCache = new WeakMap<
    Readonly<Record<string, Session>>,
    Map<string, Session[]>
>();

function getDirectChildrenIndex(
    allSessions: Readonly<Record<string, Session>>,
): Map<string, Session[]> {
    let index = directChildrenIndexCache.get(allSessions);
    if (index) return index;

    index = new Map<string, Session[]>();
    for (const id in allSessions) {
        const s = allSessions[id];
        if (!s) continue;
        const parentId = getSessionParentId(s);
        if (!parentId) continue;
        const bucket = index.get(parentId);
        if (bucket) bucket.push(s);
        else index.set(parentId, [s]);
    }
    directChildrenIndexCache.set(allSessions, index);
    return index;
}

/**
 * Collects all descendant sessions of `parentId` from the given sessions map.
 */
export function collectDescendantSubsessions(
    parentId: string,
    allSessions: Readonly<Record<string, Session>>,
): Session[] {
    const index = getDirectChildrenIndex(allSessions);
    const directChildren = index.get(parentId);
    if (!directChildren || directChildren.length === 0) return [];

    const descendants: Session[] = [];
    const visited = new Set<string>([parentId]);
    const queue: Session[] = [];
    for (let i = 0; i < directChildren.length; i++) {
        const child = directChildren[i];
        if (visited.has(child.id)) continue;
        visited.add(child.id);
        descendants.push(child);
        queue.push(child);
    }

    for (let head = 0; head < queue.length; head++) {
        const children = index.get(queue[head].id);
        if (!children) continue;
        for (let i = 0; i < children.length; i++) {
            const child = children[i];
            if (visited.has(child.id)) continue;
            visited.add(child.id);
            descendants.push(child);
            queue.push(child);
        }
    }
    return descendants;
}

/**
 * Returns true if any descendant subsession of `parentId` currently shows an unread completion dot.
 * Short-circuits on the first match and reuses a per-snapshot parent->children index so selector
 * checks across all rows stay O(1) for sessions without children and avoid allocating result arrays.
 */
export function hasUnreadDescendantSubsession(
    parentId: string,
    allSessions: Readonly<Record<string, Session>>,
    getLocalLastViewedAt: (sessionId: string) => number,
    now: number = Date.now(),
): boolean {
    const index = getDirectChildrenIndex(allSessions);
    const directChildren = index.get(parentId);
    if (!directChildren || directChildren.length === 0) return false;

    // Fast path: check direct children first without allocating a traversal stack or visited set.
    let hasGrandchildren = false;
    for (let i = 0; i < directChildren.length; i++) {
        const child = directChildren[i];
        if (hasVisibleUnreadCompletionSince(child, getLocalLastViewedAt(child.id), now)) {
            return true;
        }
        if (!hasGrandchildren && index.has(child.id)) {
            hasGrandchildren = true;
        }
    }
    if (!hasGrandchildren) return false;

    // Deep path: DFS for grandchildren+ with cycle protection.
    const visited = new Set<string>([parentId]);
    const stack: Session[] = [];
    for (let i = 0; i < directChildren.length; i++) {
        const child = directChildren[i];
        visited.add(child.id);
        const grandchildren = index.get(child.id);
        if (grandchildren) {
            for (let j = 0; j < grandchildren.length; j++) {
                stack.push(grandchildren[j]);
            }
        }
    }
    while (stack.length > 0) {
        const current = stack.pop()!;
        if (visited.has(current.id)) continue;
        visited.add(current.id);
        if (hasVisibleUnreadCompletionSince(current, getLocalLastViewedAt(current.id), now)) {
            return true;
        }
        const nextChildren = index.get(current.id);
        if (nextChildren) {
            for (let i = 0; i < nextChildren.length; i++) {
                const next = nextChildren[i];
                if (!visited.has(next.id)) {
                    stack.push(next);
                }
            }
        }
    }
    return false;
}

/**
 * Collects all descendant subsessions of `parentId` that currently show an unread completion dot.
 */
export function collectUnreadDescendantSubsessions(
    parentId: string,
    allSessions: Readonly<Record<string, Session>>,
    getLocalLastViewedAt: (sessionId: string) => number,
    now: number = Date.now(),
): Session[] {
    return collectDescendantSubsessions(parentId, allSessions).filter((child) =>
        hasVisibleUnreadCompletionSince(child, getLocalLastViewedAt(child.id), now),
    );
}

function isArchivableSubsession(session: Session): boolean {
    if (session.accessLevel) return false;
    if (isSessionArchived(session)) return false;
    return session.active || Boolean(session.metadata?.machineId);
}

/**
 * Returns true if any descendant subsession of `parentId` can be archived.
 * Short-circuits on the first match and reuses the per-snapshot parent->children index so selector
 * checks across all rows stay O(1) for sessions without children and avoid allocating result arrays.
 */
export function hasArchivableDescendantSubsession(
    parentId: string,
    allSessions: Readonly<Record<string, Session>>,
): boolean {
    const index = getDirectChildrenIndex(allSessions);
    const directChildren = index.get(parentId);
    if (!directChildren || directChildren.length === 0) return false;

    // Fast path: check direct children first without allocating a traversal stack or visited set.
    let hasGrandchildren = false;
    for (let i = 0; i < directChildren.length; i++) {
        const child = directChildren[i];
        if (isArchivableSubsession(child)) {
            return true;
        }
        if (!hasGrandchildren && index.has(child.id)) {
            hasGrandchildren = true;
        }
    }
    if (!hasGrandchildren) return false;

    // Deep path: DFS for grandchildren+ with cycle protection (traverses through archived intermediates).
    const visited = new Set<string>([parentId]);
    const stack: Session[] = [];
    for (let i = 0; i < directChildren.length; i++) {
        const child = directChildren[i];
        visited.add(child.id);
        const grandchildren = index.get(child.id);
        if (grandchildren) {
            for (let j = 0; j < grandchildren.length; j++) {
                stack.push(grandchildren[j]);
            }
        }
    }
    while (stack.length > 0) {
        const current = stack.pop()!;
        if (visited.has(current.id)) continue;
        visited.add(current.id);
        if (isArchivableSubsession(current)) {
            return true;
        }
        const nextChildren = index.get(current.id);
        if (nextChildren) {
            for (let i = 0; i < nextChildren.length; i++) {
                const next = nextChildren[i];
                if (!visited.has(next.id)) {
                    stack.push(next);
                }
            }
        }
    }
    return false;
}

export type CollapsedSubsessionIndicator = 'permission_required' | 'working' | 'unread' | null;

const AWAITING_RESPONSE_MAX_MS = 120_000;

function getSessionCollapsedIndicator(
    session: Session,
    localLastViewedAt: number,
    now: number,
): CollapsedSubsessionIndicator {
    if (session.presence === 'online') {
        if (session.agentState?.requests && Object.keys(session.agentState.requests).length > 0) {
            return 'permission_required';
        }
        if (
            session.thinking === true
            || (session.awaitingResponseSince != null && now - session.awaitingResponseSince < AWAITING_RESPONSE_MAX_MS)
        ) {
            return 'working';
        }
    }
    if (hasVisibleUnreadCompletionSince(session, localLastViewedAt, now, AWAITING_RESPONSE_MAX_MS)) {
        return 'unread';
    }
    return null;
}

/**
 * Computes the highest-priority status indicator among collapsed `sessions` and all of their
 * descendants in `childrenByParentId` (with cycle protection).
 * Priority: permission_required (yellow pulsing) > working (blue pulsing) > unread (blue static) > null.
 */
export function getCollapsedSubsessionsIndicator(
    sessions: readonly Session[],
    childrenByParentId: ReadonlyMap<string, Session[]> | undefined,
    getLocalLastViewedAt: (sessionId: string) => number,
    now: number = Date.now(),
): CollapsedSubsessionIndicator {
    if (sessions.length === 0) return null;

    let best: CollapsedSubsessionIndicator = null;
    const visited = new Set<string>();
    const stack: Session[] = [];

    for (let i = 0; i < sessions.length; i++) {
        stack.push(sessions[i]);
    }

    while (stack.length > 0) {
        const current = stack.pop()!;
        if (visited.has(current.id)) continue;
        visited.add(current.id);

        const indicator = getSessionCollapsedIndicator(
            current,
            getLocalLastViewedAt(current.id),
            now,
        );
        if (indicator === 'permission_required') {
            return 'permission_required';
        }
        if (indicator === 'working') {
            best = 'working';
        } else if (indicator === 'unread' && best === null) {
            best = 'unread';
        }

        const children = childrenByParentId?.get(current.id);
        if (children) {
            for (let i = 0; i < children.length; i++) {
                const child = children[i];
                if (!visited.has(child.id)) {
                    stack.push(child);
                }
            }
        }
    }

    return best;
}

/**
 * Collects all descendant subsessions that have not been archived yet (both live and
 * offline/disconnected own sessions), so parent archiving can cascade cleanly without
 * leaving orphaned subsessions behind.
 */
export function collectArchivableDescendantSubsessions(
    parentId: string,
    allSessions: Readonly<Record<string, Session>>,
): Session[] {
    return collectDescendantSubsessions(parentId, allSessions).filter(isArchivableSubsession);
}
