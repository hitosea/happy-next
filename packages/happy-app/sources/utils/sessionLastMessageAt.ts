import type { Session } from '@/sync/storageTypes';

type SortableSession = Pick<Session, 'id' | 'lastMessageAt' | 'createdAt'>;

// A session only moves above the one listed before it once its last message is this much newer,
// so two sessions replying at the same time keep their places instead of swapping on every message.
const OVERTAKE_MS = 10_000;

// Position of each session in the last computed order, shared by every list sorted by last message.
let displayRank = new Map<string, number>();
let orderedIds: string[] = [];
let orderedTimes: number[] = [];

// When the conversation last moved. Session.updatedAt also advances on presence heartbeats and
// metadata/state writes, so it only serves as the sync cursor and must not be shown or sorted by.
export function sessionLastMessageAt(session: Pick<Session, 'lastMessageAt' | 'createdAt'>): number {
    return session.lastMessageAt ?? session.createdAt;
}

// Recomputes the shared order from every known session, starting from the previous order: sessions
// not seen before join by time, then each one climbs past those before it only while it is more
// than OVERTAKE_MS newer. Call whenever the session set or a session's last message time changes.
export function updateSessionDisplayOrder(sessions: SortableSession[]): void {
    const count = sessions.length;

    // Fast path: when session membership is unchanged (the common case on every heartbeat, thinking
    // toggle, metadata update, or single-session message tick), update times in place without
    // allocating/sorting arrays or rebuilding `displayRank`.
    if (count === orderedIds.length && count === displayRank.size) {
        let sameMembership = true;
        let anyTimeChanged = false;
        // Quick membership + timestamp check; only mutate `orderedTimes` after verifying no duplicates/new IDs.
        let matched = 0;
        for (let i = 0; i < count; i++) {
            const session = sessions[i];
            const rank = displayRank.get(session.id);
            if (rank === undefined) {
                sameMembership = false;
                break;
            }
            matched++;
            if (orderedTimes[rank] !== sessionLastMessageAt(session)) {
                anyTimeChanged = true;
            }
        }
        if (sameMembership && matched === count) {
            if (!anyTimeChanged) {
                return;
            }
            // Verify there are no duplicate IDs in `sessions` before mutating in place.
            let seenDuplicates = false;
            if (count > 1) {
                // Only check for duplicates if any session didn't match its rank uniquely:
                // track via a lightweight visited count only when needed? Better: fill a temp array or check length.
                const seen = new Set<string>();
                for (let i = 0; i < count; i++) {
                    const id = sessions[i].id;
                    if (seen.has(id)) {
                        seenDuplicates = true;
                        break;
                    }
                    seen.add(id);
                }
            }
            if (!seenDuplicates) {
                for (let i = 0; i < count; i++) {
                    const session = sessions[i];
                    const rank = displayRank.get(session.id)!;
                    orderedTimes[rank] = sessionLastMessageAt(session);
                }
                let minChanged = count;
                let maxChanged = -1;
                for (let i = 1; i < count; i++) {
                    let j = i;
                    while (j > 0 && orderedTimes[j] - orderedTimes[j - 1] > OVERTAKE_MS) {
                        const tmpId = orderedIds[j - 1];
                        orderedIds[j - 1] = orderedIds[j];
                        orderedIds[j] = tmpId;
                        const tmpTime = orderedTimes[j - 1];
                        orderedTimes[j - 1] = orderedTimes[j];
                        orderedTimes[j] = tmpTime;
                        if (j - 1 < minChanged) minChanged = j - 1;
                        if (j > maxChanged) maxChanged = j;
                        j--;
                    }
                }
                if (maxChanged >= minChanged) {
                    for (let i = minChanged; i <= maxChanged; i++) {
                        displayRank.set(orderedIds[i], i);
                    }
                }
                return;
            }
        }
    }

    const known: SortableSession[] = [];
    const added: SortableSession[] = [];
    for (let i = 0; i < count; i++) {
        const session = sessions[i];
        if (displayRank.has(session.id)) {
            known.push(session);
        } else {
            added.push(session);
        }
    }
    known.sort((a, b) => displayRank.get(a.id)! - displayRank.get(b.id)!);
    added.sort((a, b) => sessionLastMessageAt(b) - sessionLastMessageAt(a));

    const order = known.concat(added);
    const nextIds = new Array<string>(order.length);
    const nextTimes = new Array<number>(order.length);
    for (let i = 0; i < order.length; i++) {
        nextIds[i] = order[i].id;
        nextTimes[i] = sessionLastMessageAt(order[i]);
    }

    for (let i = 1; i < nextIds.length; i++) {
        let j = i;
        while (j > 0 && nextTimes[j] - nextTimes[j - 1] > OVERTAKE_MS) {
            const tmpId = nextIds[j - 1];
            nextIds[j - 1] = nextIds[j];
            nextIds[j] = tmpId;
            const tmpTime = nextTimes[j - 1];
            nextTimes[j - 1] = nextTimes[j];
            nextTimes[j] = tmpTime;
            j--;
        }
    }

    const nextRank = new Map<string, number>();
    for (let i = 0; i < nextIds.length; i++) {
        nextRank.set(nextIds[i], i);
    }
    displayRank = nextRank;
    orderedIds = nextIds;
    orderedTimes = nextTimes;
}

export function compareSessionsByLastMessage(a: SortableSession, b: SortableSession): number {
    const rankA = displayRank.get(a.id);
    const rankB = displayRank.get(b.id);
    if (rankA !== undefined && rankB !== undefined) {
        return rankA - rankB;
    }
    return sessionLastMessageAt(b) - sessionLastMessageAt(a);
}
