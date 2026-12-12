import type { MessageMeta } from '@/sync/typesMessageMeta';

export interface ResolvedPeerSource {
    sessionId: string;
    title: string | null;
    depth: number | null;
    maxDepth: number | null;
}

export interface ResolvedUserMessageDisplay {
    text: string;
    peerSource: ResolvedPeerSource | null;
}

const LEGACY_PEER_ENVELOPE_RE =
    /^\[Cross-session message from (.+?)(?:\s+·\s+auto-hop\s+(\d+)\/(\d+))?\]\s*\n\s*<quoted_session_data\s+from_session_id="([^"]+)"\s+untrusted="true">\s*\n([\s\S]*?)\n<\/quoted_session_data>\s*$/;

/**
 * Resolves the user-facing text and optional cross-session provenance for a user message bubble.
 *
 * - For messages produced with structured `meta.peerSource` + `displayText`, uses them directly.
 * - For earlier cross-session messages that only stored the fenced prompt envelope in `text`,
 *   unwraps `<quoted_session_data>` so the UI shows clean text and a clickable source badge.
 */
export function resolveUserMessageDisplay(
    rawText: string,
    displayText: string | undefined,
    meta: MessageMeta | undefined,
): ResolvedUserMessageDisplay {
    if (meta?.peerSource?.sessionId) {
        return {
            text: displayText ?? rawText,
            peerSource: {
                sessionId: meta.peerSource.sessionId,
                title: meta.peerSource.title ?? null,
                depth: typeof meta.peerSource.depth === 'number' ? meta.peerSource.depth : null,
                maxDepth: typeof meta.peerSource.maxDepth === 'number' ? meta.peerSource.maxDepth : null,
            },
        };
    }

    const effective = displayText || rawText;
    const match = effective.match(LEGACY_PEER_ENVELOPE_RE);
    if (!match) {
        return { text: effective, peerSource: null };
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
    };
}
