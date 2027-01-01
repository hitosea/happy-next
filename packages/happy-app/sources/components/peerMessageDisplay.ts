import type { MessageMeta } from '@/sync/typesMessageMeta';

export interface ResolvedPeerSource {
    sessionId: string;
    title: string | null;
    depth: number | null;
    maxDepth: number | null;
}

export interface ResolvedSubsessionCallback {
    subsessionId: string;
    subsessionTitle: string | null;
    status: 'awaiting_approval' | 'completed' | 'failed' | 'stopped';
    batchCompleted: number | null;
    batchTotal: number | null;
}

export interface ResolvedUserMessageDisplay {
    text: string;
    peerSource: ResolvedPeerSource | null;
    subsessionCallback: ResolvedSubsessionCallback | null;
}

export function isPeerAutoReplyLimitReached(peerSource: ResolvedPeerSource | null): boolean {
    return (
        peerSource !== null &&
        peerSource.depth !== null &&
        peerSource.maxDepth !== null &&
        peerSource.maxDepth > 0 &&
        peerSource.depth >= peerSource.maxDepth
    );
}

const LEGACY_PEER_ENVELOPE_RE =
    /^\[Cross-session message from (.+?)(?:\s+·\s+auto-hop\s+(\d+)\/(\d+))?\]\s*\n\s*<quoted_session_data\s+from_session_id="([^"]+)"\s+untrusted="true">\s*\n([\s\S]*?)\n<\/quoted_session_data>\s*$/;

const SUBSESSION_CALLBACK_ENVELOPE_RE =
    /^<subsession-callback\s+subsession_id="([^"]+)"\s+status="(awaiting_approval|completed|failed|stopped)">\s*\n([\s\S]*?)\n<\/subsession-callback>\s*$/;

/**
 * Resolves the user-facing text and optional cross-session or subsession-callback provenance
 * for a user message bubble.
 *
 * - For structured `meta.subsessionCallback` + `displayText`, renders clean callback card + summary.
 * - For structured `meta.peerSource` + `displayText`, renders clean peer source chip + body.
 * - Falls back to unwrapping fenced XML envelopes for older messages.
 */
export function resolveUserMessageDisplay(
    rawText: string,
    displayText: string | undefined,
    meta: MessageMeta | undefined,
): ResolvedUserMessageDisplay {
    if (meta?.subsessionCallback?.subsessionId) {
        const cb = meta.subsessionCallback;
        return {
            text: displayText ?? rawText,
            peerSource: null,
            subsessionCallback: {
                subsessionId: cb.subsessionId,
                subsessionTitle: cb.subsessionTitle ?? null,
                status: cb.status,
                batchCompleted: typeof cb.batchCompleted === 'number' ? cb.batchCompleted : null,
                batchTotal: typeof cb.batchTotal === 'number' ? cb.batchTotal : null,
            },
        };
    }

    if (meta?.peerSource?.sessionId) {
        return {
            text: displayText ?? rawText,
            peerSource: {
                sessionId: meta.peerSource.sessionId,
                title: meta.peerSource.title ?? null,
                depth: typeof meta.peerSource.depth === 'number' ? meta.peerSource.depth : null,
                maxDepth: typeof meta.peerSource.maxDepth === 'number' ? meta.peerSource.maxDepth : null,
            },
            subsessionCallback: null,
        };
    }

    const effective = displayText || rawText;

    const cbMatch = effective.match(SUBSESSION_CALLBACK_ENVELOPE_RE);
    if (cbMatch) {
        const [, subsessionId, status, inner] = cbMatch;
        const lines = inner.split('\n').map((l) => l.trim()).filter(Boolean);
        const previewIdx = lines.findIndex((l) => l.startsWith('Output preview'));
        const bodyLines = previewIdx >= 0
            ? lines.slice(previewIdx + 1).filter((l) => !l.startsWith('Use `happy subsession'))
            : lines.filter((l) => !l.startsWith('Use `happy subsession'));
        return {
            text: bodyLines.join('\n').trim() || lines[0] || effective,
            peerSource: null,
            subsessionCallback: {
                subsessionId,
                subsessionTitle: null,
                status: status as 'awaiting_approval' | 'completed' | 'failed' | 'stopped',
                batchCompleted: null,
                batchTotal: null,
            },
        };
    }

    const match = effective.match(LEGACY_PEER_ENVELOPE_RE);
    if (!match) {
        return { text: effective, peerSource: null, subsessionCallback: null };
    }

    const [, rawSender, rawDepth, rawMaxDepth, sessionId, body] = match;
    const suffix = ` (${sessionId})`;
    const title = rawSender.endsWith(suffix)
        ? rawSender.slice(0, -suffix.length).trim() || null
        : rawSender === sessionId
            ? null
            : rawSender.trim() || null;

    return {
        text: body.trim(),
        peerSource: {
            sessionId,
            title,
            depth: rawDepth ? Number.parseInt(rawDepth, 10) : null,
            maxDepth: rawMaxDepth ? Number.parseInt(rawMaxDepth, 10) : null,
        },
        subsessionCallback: null,
    };
}
