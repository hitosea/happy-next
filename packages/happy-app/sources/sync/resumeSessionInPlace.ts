import { encodeBase64 } from '@/encryption/base64';
import {
    machineResumeSessionInPlace,
    sessionGetResumeTarget,
    sessionWake,
} from '@/sync/ops';
import { resolveResumeMcpServers } from '@/sync/mcp/sessionMcp';
import { buildAppendSystemPrompt } from '@/sync/prompt/systemPrompt';
import { sync } from '@/sync/sync';
import type { Session } from '@/sync/storageTypes';

export type InPlaceResumeOutcome =
    | { status: 'resumed'; sessionId: string }
    | { status: 'fallback' }
    | { status: 'error'; message: string; reason?: string };

function resolveInPlaceAgentAndNativeId(session: Session): {
    agent: 'claude' | 'codex' | 'antigravity' | 'deepseek' | 'qoder';
    nativeSessionId: string;
} | null {
    const metadata = session.metadata;
    if (!metadata) return null;

    const flavor = metadata.flavor;
    if (flavor === 'gemini') {
        // Gemini sessions do not consistently persist a nativeSessionId in metadata yet;
        // fall back to the legacy fork-and-resume path.
        return null;
    }
    if (flavor === 'codex' && metadata.codexSessionId) {
        return { agent: 'codex', nativeSessionId: metadata.codexSessionId };
    }
    if (flavor === 'qoder' && metadata.qoderSessionId) {
        return { agent: 'qoder', nativeSessionId: metadata.qoderSessionId };
    }
    if (flavor === 'antigravity' && metadata.antigravitySessionId) {
        return { agent: 'antigravity', nativeSessionId: metadata.antigravitySessionId };
    }
    if (flavor === 'deepseek' && metadata.deepseekSessionId) {
        return { agent: 'deepseek', nativeSessionId: metadata.deepseekSessionId };
    }
    if (metadata.claudeSessionId) {
        return { agent: 'claude', nativeSessionId: metadata.claudeSessionId };
    }
    return null;
}

/**
 * Attempt to revive a disconnected or archived session in place under its original sessionId
 * (preserving message history, metadata, and list identity without forking or backfilling).
 *
 * Returns:
 * - `{ status: 'resumed', sessionId }`: successfully revived in place; caller must NOT archive or fork.
 * - `{ status: 'fallback' }`: in-place revival does not apply or remote CLI/server is too old; caller
 *   should fall back to the legacy fork-and-resume flow.
 * - `{ status: 'error', message, reason }`: explicit error (e.g. missing directory or native history);
 *   caller should show the error instead of blindly forking.
 */
export async function tryResumeSessionInPlace(session: Session): Promise<InPlaceResumeOutcome> {
    // Only revive stopped/archived owned non-subsession sessions.
    if (session.active && !session.hibernated) {
        return { status: 'fallback' };
    }
    if (session.accessLevel || session.parentSessionId) {
        return { status: 'fallback' };
    }

    const machineId = session.metadata?.machineId;
    const directory = session.metadata?.path;
    if (!machineId || !directory) {
        return { status: 'fallback' };
    }

    const resolved = resolveInPlaceAgentAndNativeId(session);
    if (!resolved) {
        return { status: 'fallback' };
    }

    const targetRes = await sessionGetResumeTarget(session.id);
    if (!targetRes.ok) {
        if (targetRes.unsupported) {
            return { status: 'fallback' };
        }
        return { status: 'error', message: targetRes.error || 'Failed to load session resume info' };
    }

    const { target } = targetRes;
    if (target.isSubsession) {
        return { status: 'fallback' };
    }

    // If the session is currently hibernated, wake it directly through the server/daemon.
    if (target.hibernated) {
        const wakeRes = await sessionWake(session.id);
        if (wakeRes.ok) {
            await sync.refreshSessions().catch(() => {});
            return { status: 'resumed', sessionId: session.id };
        }
        // If the local hibernation snapshot was lost, fall through to full E2E in-place revival below.
        if (wakeRes.reason !== 'snapshot_not_found' && wakeRes.reason !== 'not_hibernated') {
            return {
                status: 'error',
                reason: wakeRes.reason,
                message: wakeRes.error || wakeRes.reason || 'Failed to wake session',
            };
        }
    }

    const rawDataKey = sync.getSessionDataKey(session.id);
    const encryptionKeyBase64 = rawDataKey ? encodeBase64(rawDataKey) : undefined;
    const mcpServers = await resolveResumeMcpServers(session.metadata?.externalContext);

    const resumeResult = await machineResumeSessionInPlace(machineId, {
        sessionId: session.id,
        sessionTag: target.tag,
        ...(encryptionKeyBase64 ? { encryptionKeyBase64 } : {}),
        directory,
        agent: resolved.agent,
        nativeSessionId: resolved.nativeSessionId,
        qoderBuild: session.metadata?.qoderBuild,
        ...(session.permissionMode ? { permissionMode: session.permissionMode } : {}),
        appendSystemPrompt: buildAppendSystemPrompt(session.metadata?.externalContext),
        ...(mcpServers?.length ? { mcpServers } : {}),
    });

    if (resumeResult.type === 'success') {
        await sync.refreshSessions().catch(() => {});
        return { status: 'resumed', sessionId: resumeResult.sessionId || session.id };
    }

    if (resumeResult.unsupported) {
        return { status: 'fallback' };
    }

    return {
        status: 'error',
        reason: resumeResult.reason,
        message: resumeResult.errorMessage,
    };
}
