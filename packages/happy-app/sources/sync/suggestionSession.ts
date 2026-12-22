import { collectDescendantSubsessions, compareSubsessions, getSessionParentId, isSubsessionAwaitingPermission } from '@/components/subsessionTree';
import { storage } from '@/sync/storage';
import type { Session } from '@/sync/storageTypes';
import { agentDisplayName } from '@/utils/agentChoice';
import { extractProjectName } from '@/utils/projectSettings';
import { compareSessionsByLastMessage } from '@/utils/sessionLastMessageAt';
import { isSessionArchived } from '@/utils/sessionLifecycle';
import { getSessionName } from '@/utils/sessionUtils';

export type SessionMentionStatus = 'permission_required' | 'thinking' | 'online' | 'offline';

export interface SessionMentionItem {
    id: string;
    title: string;
    insertText: string;
    group: 'subsession' | 'other';
    isParent: boolean;
    status: SessionMentionStatus;
    agentName?: string;
    directoryName?: string;
}

export interface SessionMentionSearchResult {
    items: SessionMentionItem[];
    hasSubsessions: boolean;
}

const DEFAULT_LIMIT = 50;

export function formatSessionMentionText(title: string, sessionId: string): string {
    const cleanTitle = title.replace(/\s+/g, ' ').trim() || sessionId;
    return `#${cleanTitle}(${sessionId})`;
}

function matchSessionScore(session: Session, title: string, directoryName: string | undefined, agentName: string | undefined, term: string): number {
    if (!term) return 1;
    const q = term.toLowerCase();
    const lowerTitle = title.toLowerCase();
    const lowerId = session.id.toLowerCase();

    if (lowerTitle.startsWith(q) || lowerId.startsWith(q)) {
        return 3;
    }
    if (lowerTitle.includes(q) || lowerId.includes(q)) {
        return 2;
    }
    const path = session.metadata?.path?.toLowerCase() ?? '';
    const dir = directoryName?.toLowerCase() ?? '';
    const agent = agentName?.toLowerCase() ?? '';
    const flavor = session.metadata?.flavor?.toLowerCase() ?? '';
    if (dir.includes(q) || path.includes(q) || agent.includes(q) || flavor.includes(q)) {
        return 1;
    }
    return 0;
}

function otherSessionTier(session: Session): number {
    if (isSessionArchived(session)) return 2;
    if (session.active) return 0;
    return 1;
}

function compareOtherSessions(a: Session, b: Session, parentSessionId: string | null): number {
    if (parentSessionId) {
        if (a.id === parentSessionId && b.id !== parentSessionId) return -1;
        if (b.id === parentSessionId && a.id !== parentSessionId) return 1;
    }
    const tierDiff = otherSessionTier(a) - otherSessionTier(b);
    if (tierDiff !== 0) {
        return tierDiff;
    }
    return compareSessionsByLastMessage(a, b);
}

function compareMentionSubsessions(a: Session, b: Session): number {
    const aArchived = isSessionArchived(a);
    const bArchived = isSessionArchived(b);
    if (aArchived !== bArchived) {
        return aArchived ? 1 : -1;
    }
    return compareSubsessions(a, b);
}

function resolveSessionMentionStatus(session: Session): SessionMentionStatus {
    if (isSessionArchived(session)) {
        return 'offline';
    }
    const isOnline = Boolean(session.active) && session.presence === 'online';
    if (!isOnline) {
        return 'offline';
    }
    if (isSubsessionAwaitingPermission(session)) {
        return 'permission_required';
    }
    if (session.thinking === true) {
        return 'thinking';
    }
    return 'online';
}

function toSessionMentionItem(
    session: Session,
    group: 'subsession' | 'other',
    parentSessionId: string | null,
): SessionMentionItem {
    const title = getSessionName(session);
    const agentName = session.metadata?.flavor
        ? agentDisplayName(session.metadata.flavor, session.metadata.qoderBuild).trim() || undefined
        : undefined;
    const directoryName = session.metadata?.path
        ? extractProjectName(session.metadata.path) || undefined
        : undefined;
    return {
        id: session.id,
        title,
        insertText: formatSessionMentionText(title, session.id),
        group,
        isParent: Boolean(parentSessionId && session.id === parentSessionId),
        status: resolveSessionMentionStatus(session),
        agentName,
        directoryName,
    };
}

/**
 * Search sessions for `#` session-mention autocomplete.
 * - Excludes only the current session itself (includes online, offline, and archived sessions).
 * - When the current session has matching subsessions, places them first under the `subsession`
 *   group and puts remaining sessions under the `other` group.
 * - Within other sessions, orders online > offline > archived, each by most recent message first.
 * - When there are no matching subsessions, returns all matching sessions flat with `hasSubsessions: false`.
 */
export function searchSessionMentions(
    currentSessionId: string | null,
    query: string,
    options?: {
        sessions?: Readonly<Record<string, Session>>;
        limit?: number;
    },
): SessionMentionSearchResult {
    const allSessions = options?.sessions ?? storage.getState().sessions;
    const limit = options?.limit ?? DEFAULT_LIMIT;
    const trimmedQuery = query.trim();

    const currentSession = currentSessionId ? allSessions[currentSessionId] : undefined;
    const parentSessionId = currentSession ? getSessionParentId(currentSession) : null;

    const rawSubsessions = currentSessionId
        ? collectDescendantSubsessions(currentSessionId, allSessions)
            .filter((s) => s.id !== currentSessionId)
        : [];
    rawSubsessions.sort(compareMentionSubsessions);
    const subsessionIds = new Set(rawSubsessions.map((s) => s.id));

    const rawOthers = Object.values(allSessions).filter(
        (s) => s.id !== currentSessionId && !subsessionIds.has(s.id),
    );
    rawOthers.sort((a, b) => compareOtherSessions(a, b, parentSessionId));

    const filterAndRank = (list: Session[], group: 'subsession' | 'other'): SessionMentionItem[] => {
        if (!trimmedQuery) {
            return list.map((s) => toSessionMentionItem(s, group, parentSessionId));
        }
        const scored: { item: SessionMentionItem; score: number; index: number }[] = [];
        for (let i = 0; i < list.length; i++) {
            const s = list[i];
            const item = toSessionMentionItem(s, group, parentSessionId);
            const score = matchSessionScore(s, item.title, item.directoryName, item.agentName, trimmedQuery);
            if (score > 0) {
                scored.push({ item, score, index: i });
            }
        }
        scored.sort((a, b) => (b.score - a.score) || (a.index - b.index));
        return scored.map((entry) => entry.item);
    };

    const matchedSubsessions = filterAndRank(rawSubsessions, 'subsession');
    const matchedOthers = filterAndRank(rawOthers, 'other');

    const hasSubsessions = matchedSubsessions.length > 0;
    const combined = [...matchedSubsessions, ...matchedOthers].slice(0, limit);

    return {
        items: combined,
        hasSubsessions,
    };
}
