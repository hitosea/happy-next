import * as React from 'react';
import { Modal } from '@/modal';
import type { Session } from '@/sync/storageTypes';
import { machineForkClaudeSession, machineForkGeminiSession, machineForkCodexSession, machineForkQoderSession, machineForkAntigravitySession, machineForkDeepSeekSession, machineSpawnNewSession } from '@/sync/ops';
import { sync } from '@/sync/sync';
import { archiveAfterResume } from '@/sync/archiveSessionFromApp';
import { tryResumeSessionInPlace } from '@/sync/resumeSessionInPlace';
import { t } from '@/text';
import { agentDisplayName } from '@/utils/agentChoice';
import { copySessionMetadata, copySessionModeSettings, generateCopyTitle, getSessionName } from '@/utils/sessionUtils';
import { buildAppendSystemPrompt } from '@/sync/prompt/systemPrompt';
import { resolveResumeMcpServers } from '@/sync/mcp/sessionMcp';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';

export type SessionForkMode = 'resume' | 'copy';

/**
 * Picks up a past session again: `resume` brings an ended one back, `copy` starts a second session
 * from where a running one is. Either way the agent's own session is forked on the machine and a new
 * Happy session spawned on it, after asking the user first; one at a time, `resumingSessionId` being
 * the session in progress. Shared by the session history and a machine's recent sessions.
 */
export function useSessionFork() {
    const navigateToSession = useNavigateToSession();
    const [resumingSessionId, setResumingSessionId] = React.useState<string | null>(null);

const forkSession = React.useCallback(async (session: Session, mode: SessionForkMode) => {
    if (resumingSessionId) return;
    const flavor = session.metadata?.flavor;
    const claudeSessionId = session.metadata?.claudeSessionId;
    const codexSessionId = session.metadata?.codexSessionId;
    const antigravitySessionId = session.metadata?.antigravitySessionId;
    const deepseekSessionId = session.metadata?.deepseekSessionId;
    const qoderSessionId = session.metadata?.qoderSessionId;
    const machineId = session.metadata?.machineId;
    const directory = session.metadata?.path;

    // Guard: must have a forkable session identifier
    if (!claudeSessionId && flavor !== 'gemini' && !codexSessionId && !qoderSessionId && !antigravitySessionId && !deepseekSessionId) return;
    if (!directory) {
        Modal.alert(t('common.error'), t('claudeHistory.pathUnavailable'));
        return;
    }
    if (!machineId) {
        Modal.alert(t('common.error'), t('claudeHistory.noMachines'));
        return;
    }

    const provider = agentDisplayName(flavor, session.metadata?.qoderBuild);
    const confirmTitle = mode === 'copy' ? t('sessionHistory.copyConfirmTitle') : t('sessionHistory.resumeConfirmTitle');
    const confirmMessage = mode === 'copy' ? t('sessionHistory.copyConfirmMessage', { provider }) : t('sessionHistory.resumeConfirmMessage', { provider });
    const confirmed = await Modal.confirm(
        confirmTitle,
        confirmMessage,
        { confirmText: t('common.continue'), cancelText: t('common.cancel') }
    );
    if (!confirmed) return;

    setResumingSessionId(session.id);
    try {
        // Preferred path for resuming disconnected or archived sessions: revive the original
        // sessionId in place without forking, backfilling, or leaving an archived duplicate behind.
        // Copying (`mode === 'copy'`) always forks into a new session.
        if (mode === 'resume') {
            const inPlace = await tryResumeSessionInPlace(session);
            if (inPlace.status === 'resumed') {
                navigateToSession(inPlace.sessionId);
                return;
            }
            if (inPlace.status === 'error') {
                Modal.alert(
                    t('common.error'),
                    inPlace.reason === 'directory_not_found'
                        ? t('claudeHistory.directoryNotFound')
                        : inPlace.message || t('claudeHistory.resumeFailed'),
                );
                return;
            }
        }

        const originalTitle = session.metadata?.summary?.text || getSessionName(session);
        let sessionTitle = originalTitle;
        if (mode === 'copy') {
            sessionTitle = generateCopyTitle(originalTitle);
        }

        let resumeSessionId: string | undefined;
        let agent: 'claude' | 'codex' | 'gemini' | 'antigravity' | 'deepseek' | 'qoder' = 'claude';

        if (flavor === 'gemini') {
            const forkResult = await machineForkGeminiSession(machineId, session.id);
            if (!forkResult.success || !forkResult.newSessionId) {
                Modal.alert(t('common.error'), forkResult.errorMessage || t('claudeHistory.resumeFailed'));
                return;
            }
            resumeSessionId = forkResult.newSessionId;
            agent = 'gemini';
        } else if (flavor === 'codex' && codexSessionId) {
            const forkResult = await machineForkCodexSession(machineId, codexSessionId, mode === 'copy' ? { borrowArchived: true } : { restoreArchived: true });
            if (!forkResult.success || !forkResult.newFilePath) {
                Modal.alert(t('common.error'), forkResult.errorMessage || t('claudeHistory.resumeFailed'));
                return;
            }
            resumeSessionId = forkResult.newFilePath;
            agent = 'codex';
        } else if (flavor === 'qoder' && qoderSessionId) {
            const forkResult = await machineForkQoderSession(machineId, qoderSessionId, directory, session.metadata?.qoderBuild);
            if (!forkResult.success || !forkResult.newSessionId) {
                Modal.alert(t('common.error'), forkResult.errorMessage || t('claudeHistory.resumeFailed'));
                return;
            }
            resumeSessionId = forkResult.newSessionId;
            agent = 'qoder';
        } else if (flavor === 'antigravity' && antigravitySessionId) {
            const forkResult = await machineForkAntigravitySession(machineId, antigravitySessionId);
            if (!forkResult.success || !forkResult.newSessionId) {
                Modal.alert(t('common.error'), forkResult.errorMessage || t('claudeHistory.resumeFailed'));
                return;
            }
            resumeSessionId = forkResult.newSessionId;
            agent = 'antigravity';
        } else if (flavor === 'deepseek' && deepseekSessionId) {
            const forkResult = await machineForkDeepSeekSession(machineId, deepseekSessionId);
            if (!forkResult.success || !forkResult.newSessionId) {
                Modal.alert(t('common.error'), forkResult.errorMessage || t('claudeHistory.resumeFailed'));
                return;
            }
            resumeSessionId = forkResult.newSessionId;
            agent = 'deepseek';
        } else if (claudeSessionId) {
            const forkResult = await machineForkClaudeSession(machineId, claudeSessionId);
            if (!forkResult.success || !forkResult.newSessionId) {
                Modal.alert(t('common.error'), forkResult.errorMessage || t('claudeHistory.resumeFailed'));
                return;
            }
            resumeSessionId = forkResult.newSessionId;
            agent = 'claude';
        } else {
            return;
        }

        const mcpServers = await resolveResumeMcpServers(session.metadata?.externalContext);
        const result = await machineSpawnNewSession({
            machineId,
            directory,
            approvedNewDirectoryCreation: false,
            agent,
            qoderBuild: session.metadata?.qoderBuild,
            resumeSessionId,
            sessionTitle,
            forkedFrom: { sessionId: session.id, title: originalTitle, contextWindowSize: session.agentState?.contextWindowSize ?? undefined },
            appendSystemPrompt: buildAppendSystemPrompt(session.metadata?.externalContext),
            ...(mcpServers?.length ? { mcpServers } : {}),
            skipForkSession: true,
        });
        if (result.type === 'requestToApproveDirectoryCreation') {
            Modal.alert(t('common.error'), t('claudeHistory.directoryNotFound'));
            return;
        }
        if (result.type === 'error') {
            Modal.alert(t('common.error'), result.errorMessage || t('claudeHistory.resumeFailed'));
            return;
        }
        if (result.type === 'success') {
            await sync.refreshSessions();
            await copySessionMetadata(session, result.sessionId).catch(e => console.warn('copySessionMetadata failed:', e));
            copySessionModeSettings(session, result.sessionId);
            if (mode === 'resume') archiveAfterResume(session);
            navigateToSession(result.sessionId);
        }
    } catch (error) {
        console.error('Failed to fork session', error);
        Modal.alert(t('common.error'), t('claudeHistory.resumeFailed'));
    } finally {
        setResumingSessionId(null);
    }
}, [navigateToSession, resumingSessionId]);

    return { resumingSessionId, forkSession };
}
