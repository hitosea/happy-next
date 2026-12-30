// Upgrading a session to the CLI version its machine now runs, from its info page or the chat
// header's menu:
// 1. Preferred path (in-place seamless upgrade): keeps the exact same sessionId and history —
//    asks the running daemon-spawned CLI to snapshot & hibernate via `restartInPlace`, then wakes
//    the same sessionId through the server/daemon using the newly installed CLI binary (or wakes
//    directly if the session is already hibernated).
// 2. Legacy fallback: for older CLIs without `restartInPlace` or terminal-started sessions,
//    stops the session, forks/resumes into a new session on the same folder, and navigates there.
// Refused while the session is thinking. `upgrade` is stable across renders, reading the session
// as it is when pressed.
import * as React from 'react';
import { useRouter } from 'expo-router';
import { Modal } from '@/modal';
import {
    machineForkClaudeSession,
    machineForkCodexSession,
    machineForkGeminiSession,
    machineForkQoderSession,
    machineForkAntigravitySession,
    machineForkDeepSeekSession,
    machineSpawnNewSession,
    sessionKill,
    sessionRestartInPlace,
    sessionWake,
} from '@/sync/ops';
import { storage } from '@/sync/storage';
import { sync } from '@/sync/sync';
import type { Session } from '@/sync/storageTypes';
import { t } from '@/text';
import { copySessionMetadata, copySessionModeSettings, getSessionName } from '@/utils/sessionUtils';
import { buildAppendSystemPrompt } from '@/sync/prompt/systemPrompt';
import { resolveResumeMcpServers } from '@/sync/mcp/sessionMcp';

export function useSessionUpgrade(session: Session | null | undefined) {
    const router = useRouter();
    const sessionRef = React.useRef(session);
    sessionRef.current = session;
    const [upgradingSessionId, setUpgradingSessionId] = React.useState<string | null>(null);
    const upgradingRef = React.useRef(false);

    const upgrade = React.useCallback(async () => {
        const session = sessionRef.current;
        const machineId = session?.metadata?.machineId;
        if (!session || !machineId || upgradingRef.current) return;

        // Block if session is thinking
        if (session.thinking) {
            Modal.alert(
                t('sessionInfo.cliUpgradeAvailable'),
                t('sessionInfo.cliUpgradeSessionBusy')
            );
            return;
        }

        // Confirm before upgrading
        const confirmed = await Modal.confirm(
            t('sessionInfo.cliUpgradeAvailable'),
            t('sessionInfo.cliUpgradeConfirm')
        );
        if (!confirmed) return;

        // Re-read the latest session snapshot after the confirmation dialog in case the
        // session transitioned to hibernated (or started thinking) while the user decided.
        const latestSession = storage.getState().sessions[session.id] ?? sessionRef.current ?? session;
        if (latestSession.thinking) {
            Modal.alert(
                t('sessionInfo.cliUpgradeAvailable'),
                t('sessionInfo.cliUpgradeSessionBusy')
            );
            return;
        }

        // Set upgrading flag only after confirmation
        upgradingRef.current = true;
        setUpgradingSessionId(latestSession.id);
        storage.getState().setSessionUpgrading(latestSession.id, true);

        try {
            // Fast path 1: Session is already hibernated — simply wake it in place with the latest CLI
            if (latestSession.hibernated === true) {
                const wakeResult = await sessionWake(latestSession.id);
                if (wakeResult.ok) {
                    await sync.refreshSessions().catch(() => {});
                    return;
                }
                Modal.alert(t('common.error'), wakeResult.error || wakeResult.reason || 'Upgrade failed');
                return;
            }

            // Fast path 2: Seamless in-place restart (same sessionId, no fork, no navigation)
            const restartResult = await sessionRestartInPlace(session.id);
            if (restartResult.ok) {
                const wakeResult = await sessionWake(session.id, { waitForDisconnectMs: 8000 });
                if (wakeResult.ok) {
                    await sync.refreshSessions().catch(() => {});
                    return;
                }
                Modal.alert(t('common.error'), wakeResult.error || wakeResult.reason || 'Upgrade failed');
                return;
            }
            if (restartResult.reason === 'busy') {
                Modal.alert(
                    t('sessionInfo.cliUpgradeAvailable'),
                    t('sessionInfo.cliUpgradeSessionBusy')
                );
                return;
            }
            if (!restartResult.unsupported) {
                Modal.alert(t('common.error'), restartResult.reason || 'Upgrade failed');
                return;
            }

            // Legacy fallback for older CLIs without `restartInPlace` or non-daemon TTY sessions:
            // Kill old session, fork native conversation, spawn a new session, and navigate there.
            await sessionKill(session.id);

            // Fork and resume — mirrors the "resume session" flow exactly
            const flavor = session.metadata?.flavor;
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
            } else if (flavor === 'codex' && session.metadata?.codexSessionId) {
                const forkResult = await machineForkCodexSession(machineId, session.metadata.codexSessionId);
                if (!forkResult.success || !forkResult.newFilePath) {
                    Modal.alert(t('common.error'), forkResult.errorMessage || t('claudeHistory.resumeFailed'));
                    return;
                }
                resumeSessionId = forkResult.newFilePath;
                agent = 'codex';
            } else if (flavor === 'qoder' && session.metadata?.qoderSessionId) {
                const forkResult = await machineForkQoderSession(machineId, session.metadata.qoderSessionId, session.metadata.path || '', session.metadata.qoderBuild);
                if (!forkResult.success || !forkResult.newSessionId) {
                    Modal.alert(t('common.error'), forkResult.errorMessage || t('claudeHistory.resumeFailed'));
                    return;
                }
                resumeSessionId = forkResult.newSessionId;
                agent = 'qoder';
            } else if (flavor === 'antigravity' && session.metadata?.antigravitySessionId) {
                const forkResult = await machineForkAntigravitySession(machineId, session.metadata.antigravitySessionId);
                if (!forkResult.success || !forkResult.newSessionId) {
                    Modal.alert(t('common.error'), forkResult.errorMessage || t('claudeHistory.resumeFailed'));
                    return;
                }
                resumeSessionId = forkResult.newSessionId;
                agent = 'antigravity';
            } else if (flavor === 'deepseek' && session.metadata?.deepseekSessionId) {
                const forkResult = await machineForkDeepSeekSession(machineId, session.metadata.deepseekSessionId);
                if (!forkResult.success || !forkResult.newSessionId) {
                    Modal.alert(t('common.error'), forkResult.errorMessage || t('claudeHistory.resumeFailed'));
                    return;
                }
                resumeSessionId = forkResult.newSessionId;
                agent = 'deepseek';
            } else if (session.metadata?.claudeSessionId) {
                const forkResult = await machineForkClaudeSession(machineId, session.metadata.claudeSessionId);
                if (!forkResult.success || !forkResult.newSessionId) {
                    Modal.alert(t('common.error'), forkResult.errorMessage || t('claudeHistory.resumeFailed'));
                    return;
                }
                resumeSessionId = forkResult.newSessionId;
                agent = 'claude';
            } else {
                Modal.alert(t('common.error'), t('claudeHistory.resumeFailed'));
                return;
            }

            // Spawn new session with forked data
            const mcpServers = await resolveResumeMcpServers(session.metadata?.externalContext);
            const result = await machineSpawnNewSession({
                machineId,
                directory: session.metadata?.path || '',
                agent,
                qoderBuild: session.metadata?.qoderBuild,
                resumeSessionId,
                skipForkSession: true,
                sessionTitle: session.metadata?.summary?.text,
                forkedFrom: { sessionId: session.id, title: session.metadata?.summary?.text || getSessionName(session), contextWindowSize: session.agentState?.contextWindowSize ?? undefined },
                appendSystemPrompt: buildAppendSystemPrompt(session.metadata?.externalContext),
                ...(mcpServers?.length ? { mcpServers } : {}),
            });

            if (result.type !== 'success') {
                Modal.alert(t('common.error'), result.type === 'error' ? result.errorMessage : 'Upgrade failed');
                return;
            }

            await copySessionMetadata(session, result.sessionId).catch(e => console.warn('copySessionMetadata failed:', e));
            copySessionModeSettings(session, result.sessionId);

            // Navigate to the new session: go back to root then push new session
            try { router.dismissAll(); } catch (_) { /* stack may already be at root */ }
            router.push(`/session/${result.sessionId}`);
        } catch (e) {
            Modal.alert(t('common.error'), e instanceof Error ? e.message : 'Unknown error');
        } finally {
            upgradingRef.current = false;
            setUpgradingSessionId(null);
            storage.getState().setSessionUpgrading(session.id, false);
        }
    }, [router]);

    return { upgrading: upgradingSessionId !== null && upgradingSessionId === session?.id, upgrade };
}
