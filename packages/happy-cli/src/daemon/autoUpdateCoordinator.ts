/**
 * Coordinates automatic CLI updates (both agent CLIs and Happy CLI itself) when the
 * account-level `cliAutoUpdateEnabled` runtime feature flag is enabled.
 *
 * Behavior:
 * - Agent CLIs with an available, daemon-updatable release are updated immediately (in the
 *   agentCliUpdater's serial queue), since updating them does not restart the daemon.
 * - Happy CLI itself is updated only when the daemon is idle (`executions === 0 && terminals === 0`),
 *   queued behind any active agent CLI updates. If the machine is busy, Happy CLI's update is
 *   deferred and retried on subsequent checks or daemon heartbeats once idle.
 * - A version that failed or was reported unsupported is not retried automatically until a newer
 *   version is published or the user disables and re-enables auto-update.
 */

import type { AgentCliStatus, CliUpdateStatus } from '@/api/types';
import { compareVersions } from '@/update/cliUpdate';
import { logger } from '@/ui/logger';
import type { AgentCliUpdateResult } from './agentCliUpdater';
import { isMachineIdleForCliRestart, type CheckResult, type MachineActivity, type UpdateNowResult } from './cliUpdater';

const ENABLE_CHECK_MAX_AGE_MS = 10 * 60_000;
const CHECK_FAILED_COOLDOWN_MS = 10 * 60_000;

export interface AutoUpdateCoordinatorOptions {
    initialEnabled: boolean;
    currentCliVersion: string;
    getActivity: () => MachineActivity;
    checkAgentClis: (maxAgeMs: number) => Promise<AgentCliStatus[]>;
    checkHappyCli: (maxAgeMs: number) => Promise<CheckResult>;
    updateAgentCli: (agent?: string) => Promise<AgentCliUpdateResult>;
    updateHappyCli: (options?: { requireIdle?: boolean }) => Promise<UpdateNowResult>;
}

function agentCliNeedsAutoUpdate(cli: AgentCliStatus): cli is AgentCliStatus & { version: string; latestVersion: string } {
    return cli.updatable === true
        && !!cli.version
        && !!cli.latestVersion
        && compareVersions(cli.latestVersion, cli.version) > 0;
}

export function createAutoUpdateCoordinator(options: AutoUpdateCoordinatorOptions) {
    let enabled = options.initialEnabled;
    let stopped = false;
    let latestAgentClis: AgentCliStatus[] = [];
    let latestHappyStatus: CliUpdateStatus = { state: 'idle' };
    const prevAgentStates = new Map<string, string>();
    let prevHappyState: string | undefined;
    const failedAgentTargets = new Map<string, string>();
    let failedHappyVersion: string | null = null;
    let unsupportedHappyVersion: string | null = null;
    let checkFailedUntil = 0;

    let evaluating = false;
    let reevaluateRequested = false;
    let microtaskScheduled = false;

    const syncAgentFailures = (statuses: AgentCliStatus[]) => {
        latestAgentClis = statuses;
        const present = new Set<string>();
        for (const cli of statuses) {
            present.add(cli.agent);
            const prevState = prevAgentStates.get(cli.agent);
            if (cli.state === 'failed' && prevState !== 'failed' && cli.latestVersion) {
                failedAgentTargets.set(cli.agent, cli.latestVersion);
            } else if (cli.state === 'idle' && (!cli.latestVersion || !cli.version || compareVersions(cli.latestVersion, cli.version) <= 0)) {
                failedAgentTargets.delete(cli.agent);
            }
            prevAgentStates.set(cli.agent, cli.state);
        }
        for (const agent of failedAgentTargets.keys()) {
            if (!present.has(agent)) {
                failedAgentTargets.delete(agent);
            }
        }
        for (const agent of prevAgentStates.keys()) {
            if (!present.has(agent)) {
                prevAgentStates.delete(agent);
            }
        }
    };

    const syncHappyFailure = (status: CliUpdateStatus) => {
        latestHappyStatus = status;
        const latest = status.targetVersion ?? status.latestVersion;
        if (status.state === 'failed' && prevHappyState !== 'failed' && latest) {
            failedHappyVersion = latest;
        } else if (status.state === 'idle' && (!latest || compareVersions(latest, options.currentCliVersion) <= 0)) {
            failedHappyVersion = null;
        }
        prevHappyState = status.state;
    };

    const hasPendingHappyUpdate = (): boolean => {
        if (!enabled || stopped) return false;
        const latest = latestHappyStatus.latestVersion;
        if (!latest || compareVersions(latest, options.currentCliVersion) <= 0) return false;
        if (latestHappyStatus.state === 'installing' || latestHappyStatus.state === 'queued') return false;
        if (failedHappyVersion === latest || unsupportedHappyVersion === latest) return false;
        if (Date.now() < checkFailedUntil) return false;
        return true;
    };

    const runEvaluate = async (): Promise<void> => {
        if (!enabled || stopped) return;

        // 1. Trigger eligible agent CLI updates first (no daemon restart)
        const agentSnapshot = [...latestAgentClis];
        for (const snapshotCli of agentSnapshot) {
            if (!enabled || stopped) return;
            const cli = latestAgentClis.find((item) => item.agent === snapshotCli.agent) ?? snapshotCli;
            if (!agentCliNeedsAutoUpdate(cli)) continue;
            if (cli.state === 'installing' || cli.state === 'queued') continue;
            if (failedAgentTargets.get(cli.agent) === cli.latestVersion) continue;

            try {
                logger.debug(`[AUTO UPDATE] Triggering agent CLI update: ${cli.agent} (${cli.version} -> ${cli.latestVersion})`);
                const result = await options.updateAgentCli(cli.agent);
                if (result.status === 'unsupported') {
                    failedAgentTargets.set(cli.agent, cli.latestVersion);
                }
            } catch (error) {
                logger.debug(`[AUTO UPDATE] Failed to trigger agent CLI update for ${cli.agent}`, error);
            }
        }

        if (!enabled || stopped) return;

        // 2. Trigger Happy CLI update only when daemon is idle (no active executions or non-tmux terminals)
        if (!hasPendingHappyUpdate()) return;

        const targetVersion = latestHappyStatus.latestVersion!;
        const activity = options.getActivity();
        if (!isMachineIdleForCliRestart(activity)) {
            logger.debug(
                `[AUTO UPDATE] Deferring Happy CLI update to ${targetVersion} (executions=${activity.executions}, terminals=${activity.terminals})`
            );
            return;
        }

        try {
            logger.debug(`[AUTO UPDATE] Triggering Happy CLI update: ${options.currentCliVersion} -> ${targetVersion}`);
            const result = await options.updateHappyCli({ requireIdle: true });
            if (result.status === 'unsupported') {
                unsupportedHappyVersion = targetVersion;
                logger.debug(`[AUTO UPDATE] Skipping Happy CLI auto-update (${result.reason ?? 'unsupported'})`);
            } else if (result.status === 'check-failed') {
                checkFailedUntil = Date.now() + CHECK_FAILED_COOLDOWN_MS;
            }
        } catch (error) {
            logger.debug('[AUTO UPDATE] Failed to trigger Happy CLI update', error);
        }
    };

    const evaluate = async (): Promise<void> => {
        if (!enabled || stopped) return;
        if (evaluating) {
            reevaluateRequested = true;
            return;
        }
        evaluating = true;
        try {
            do {
                reevaluateRequested = false;
                await runEvaluate();
            } while (reevaluateRequested && enabled && !stopped);
        } finally {
            evaluating = false;
        }
    };

    const scheduleEvaluate = () => {
        if (!enabled || stopped || microtaskScheduled) return;
        microtaskScheduled = true;
        queueMicrotask(() => {
            microtaskScheduled = false;
            if (enabled && !stopped) {
                void evaluate();
            }
        });
    };

    return {
        hasPendingHappyUpdate,
        onAgentStatuses: (statuses: AgentCliStatus[]) => {
            syncAgentFailures(statuses);
            scheduleEvaluate();
        },
        onHappyStatus: (status: CliUpdateStatus) => {
            syncHappyFailure(status);
            scheduleEvaluate();
        },
        onChecked: () => {
            scheduleEvaluate();
        },
        setEnabled: (nextEnabled: boolean): boolean => {
            const wasEnabled = enabled;
            enabled = nextEnabled;
            if (!nextEnabled || wasEnabled || stopped) {
                return false;
            }
            // Re-enabling auto-update gives previously failed/unsupported versions a fresh attempt
            failedAgentTargets.clear();
            failedHappyVersion = null;
            unsupportedHappyVersion = null;
            checkFailedUntil = 0;

            void Promise.all([
                options.checkAgentClis(ENABLE_CHECK_MAX_AGE_MS).catch(() => null),
                options.checkHappyCli(ENABLE_CHECK_MAX_AGE_MS).catch(() => ({ latestVersion: null })),
            ]).then(([agentClis, happyCheck]) => {
                if (!enabled || stopped) return;
                if (agentClis && agentClis.length > 0 && latestAgentClis.length === 0) {
                    syncAgentFailures(agentClis);
                }
                if (happyCheck.latestVersion && !latestHappyStatus.latestVersion) {
                    syncHappyFailure({ ...latestHappyStatus, latestVersion: happyCheck.latestVersion });
                }
                return evaluate();
            });
            return true;
        },
        evaluate,
        stop: () => {
            stopped = true;
        },
    };
}
