import {
    evaluateCrossMachineTargets,
    normalizeCrossMachineAgent,
    type CrossMachineAuthRequestPayload,
    type CrossMachineCapability,
    type CrossMachinePolicy,
} from 'happy-wire';
import type { ApiSessionClient } from '@/api/apiSession';
import { SessionBridgeActionError } from './sessionBridge';

export interface CrossMachineGuardOptions {
    capability: CrossMachineCapability;
    actionName: string;
    targetMachineIds: string[];
    summary: string;
    command?: string;
    fromPath?: string;
    toPath?: string;
    machineLabels?: Record<string, string>;
    signal?: AbortSignal;
    /** Pre-fetched policy to avoid redundant KV lookups when caller already checked `isUnrestrictedAllowPolicy`. */
    policy?: CrossMachinePolicy;
}

/**
 * Fast-path check: true when the policy allows everything without any active rules.
 * Callers can skip extra target-resolution RPCs (like listing sessions/tasks/machines)
 * when no cross-machine restriction can possibly trigger.
 */
export function isUnrestrictedAllowPolicy(policy: CrossMachinePolicy): boolean {
    if (policy.defaultAction !== 'allow') {
        return false;
    }
    return !policy.rules.some((rule) => rule.enabled && rule.action !== 'allow');
}

export async function loadActiveCrossMachinePolicy(
    client: Pick<ApiSessionClient, 'getCrossMachinePolicy'>,
): Promise<CrossMachinePolicy | null> {
    if (typeof client.getCrossMachinePolicy !== 'function') {
        return null;
    }
    const policy = await client.getCrossMachinePolicy();
    if (isUnrestrictedAllowPolicy(policy)) {
        return null;
    }
    return policy;
}

export async function fetchMachineDirectory(
    client: Pick<ApiSessionClient, 'orchestratorGetContext'>,
): Promise<{
    onlineMachineIds: string[];
    machineLabels: Record<string, string>;
}> {
    const machineLabels: Record<string, string> = {};
    const onlineMachineIds: string[] = [];
    try {
        const response = await client.orchestratorGetContext();
        const machines: any[] = response?.data?.machines ?? [];
        for (const m of machines) {
            if (!m || typeof m.machineId !== 'string' || !m.machineId.trim()) {
                continue;
            }
            const id = m.machineId.trim();
            const label =
                (typeof m.displayName === 'string' && m.displayName.trim())
                || (typeof m.host === 'string' && m.host.trim())
                || id;
            machineLabels[id] = label;
            if (m.active !== false) {
                onlineMachineIds.push(id);
            }
        }
    } catch {
        // Best-effort label & online machine lookup
    }
    return { onlineMachineIds, machineLabels };
}

export async function resolveSessionMachineId(
    client: Pick<ApiSessionClient, 'peerListSessions'>,
    sessionId: string,
): Promise<string | null> {
    try {
        const listed = await client.peerListSessions({ includeSelf: true, limit: 200 });
        const sessions: any[] = (listed as any)?.sessions ?? [];
        const match = sessions.find((s) => s?.sessionId === sessionId || s?.id === sessionId);
        return typeof match?.machineId === 'string' && match.machineId.trim()
            ? match.machineId.trim()
            : null;
    } catch {
        return null;
    }
}

export async function resolveSubsessionMachineIds(
    client: Pick<ApiSessionClient, 'subsessionList'>,
    subsessionIds: string[],
    batchId?: string,
): Promise<string[]> {
    try {
        const listed = await client.subsessionList({
            ...(batchId ? { batchId } : {}),
            limit: 200,
        });
        const subsessions: any[] = (listed as any)?.subsessions ?? [];
        const wanted = new Set(subsessionIds);
        const machineIds: string[] = [];
        for (const item of subsessions) {
            const id = item?.sessionId ?? item?.id;
            if (!batchId && !wanted.has(id)) {
                continue;
            }
            if (typeof item?.machineId === 'string' && item.machineId.trim()) {
                machineIds.push(item.machineId.trim());
            }
        }
        return [...new Set(machineIds)];
    } catch {
        return [];
    }
}

export async function resolveScheduledTaskMachineId(
    client: Pick<ApiSessionClient, 'scheduledTaskList'>,
    taskId: string,
): Promise<string | null> {
    try {
        const tasks: any[] = await client.scheduledTaskList({ includeDisabled: true });
        const match = tasks.find((t) => t?.id === taskId || t?.taskId === taskId);
        return typeof match?.machineId === 'string' && match.machineId.trim()
            ? match.machineId.trim()
            : null;
    } catch {
        return null;
    }
}

function formatMachineList(ids: string[], labels?: Record<string, string>): string {
    return ids.map((id) => labels?.[id] || id).join(', ');
}

/**
 * Evaluates and enforces the user's cross-machine authorization policy for a session bridge action.
 * - Same-machine targets are always allowed without prompting.
 * - `'deny'` throws a `SessionBridgeActionError` (`cross_machine_permission_denied`, status 403).
 * - `'ask'` sends an interactive approval request to the Happy app (bypassing agent YOLO mode)
 *   and waits for the user's decision.
 */
export async function enforceCrossMachinePolicy(
    client: Pick<
        ApiSessionClient,
        'getMetadataSnapshot' | 'getCrossMachinePolicy' | 'requestCrossMachineApproval' | 'orchestratorGetContext'
    >,
    opts: CrossMachineGuardOptions,
): Promise<void> {
    const metadata = client.getMetadataSnapshot();
    const sourceMachineId = metadata?.machineId?.trim() || null;
    const agent = normalizeCrossMachineAgent(metadata?.flavor, metadata?.qoderBuild);

    const uniqueTargets = [...new Set(opts.targetMachineIds.map((id) => id.trim()).filter(Boolean))];
    const remoteTargets = uniqueTargets.filter((targetId) => !sourceMachineId || targetId !== sourceMachineId);
    if (remoteTargets.length === 0) {
        return;
    }

    const policy = opts.policy ?? (await loadActiveCrossMachinePolicy(client));
    if (!policy) {
        return;
    }

    const evaluation = evaluateCrossMachineTargets(
        policy,
        remoteTargets.map((targetMachineId) => ({
            sourceMachineId,
            targetMachineId,
            agent,
            capability: opts.capability,
        })),
    );

    if (evaluation.action === 'allow') {
        return;
    }

    let machineLabels = opts.machineLabels;
    if (!machineLabels && typeof client.orchestratorGetContext === 'function') {
        const dir = await fetchMachineDirectory(client);
        machineLabels = dir.machineLabels;
    }

    const decisive = evaluation.decisiveEvaluation;

    if (evaluation.action === 'deny') {
        const deniedIds = evaluation.deniedTargets.map((item) => item.request.targetMachineId);
        const ruleHint = decisive?.matchedRule
            ? `rule #${decisive.matchedIndex + 1}${decisive.matchedRule.note ? ` (${decisive.matchedRule.note})` : ''}`
            : 'default cross-machine policy';
        throw new SessionBridgeActionError(
            'cross_machine_permission_denied',
            `Cross-machine "${opts.capability}" to ${formatMachineList(deniedIds, machineLabels)} is blocked by ${ruleHint}.`,
            {
                statusCode: 403,
                details: {
                    capability: opts.capability,
                    actionName: opts.actionName,
                    sourceMachineId,
                    deniedMachineIds: deniedIds,
                    agent,
                    matchedRuleId: decisive?.matchedRule?.id ?? null,
                    matchedRuleIndex: decisive?.matchedIndex ?? -1,
                },
            },
        );
    }

    // evaluation.action === 'ask'
    const askIds = evaluation.askTargets.map((item) => item.request.targetMachineId);
    const targetMachineLabels: Record<string, string> = {};
    for (const id of askIds) {
        if (machineLabels?.[id]) {
            targetMachineLabels[id] = machineLabels[id];
        }
    }
    const sourceMachineLabel = (sourceMachineId && machineLabels?.[sourceMachineId])
        || metadata?.host
        || sourceMachineId
        || undefined;

    const payload: CrossMachineAuthRequestPayload = {
        sourceMachineId,
        ...(sourceMachineLabel ? { sourceMachineLabel } : {}),
        targetMachineIds: askIds,
        ...(Object.keys(targetMachineLabels).length > 0 ? { targetMachineLabels } : {}),
        agent,
        capability: opts.capability,
        actionName: opts.actionName,
        summary: opts.summary,
        ...(opts.command ? { command: opts.command } : {}),
        ...(opts.fromPath ? { fromPath: opts.fromPath } : {}),
        ...(opts.toPath ? { toPath: opts.toPath } : {}),
        matchedRuleId: decisive?.matchedRule?.id ?? null,
        matchedRuleIndex: decisive?.matchedIndex ?? -1,
        ...(decisive?.matchedRule?.note ? { matchedRuleNote: decisive.matchedRule.note } : {}),
    };

    const approval = await client.requestCrossMachineApproval(payload, { signal: opts.signal });
    if (approval.approved) {
        return;
    }

    if (approval.decision === 'canceled') {
        throw new SessionBridgeActionError(
            'cross_machine_permission_canceled',
            `Cross-machine "${opts.capability}" approval was canceled.`,
            {
                statusCode: 409,
                details: {
                    capability: opts.capability,
                    actionName: opts.actionName,
                    targetMachineIds: askIds,
                    reason: approval.reason ?? 'canceled',
                },
            },
        );
    }

    throw new SessionBridgeActionError(
        'cross_machine_permission_denied',
        `Cross-machine "${opts.capability}" to ${formatMachineList(askIds, machineLabels)} was denied by the user.`,
        {
            statusCode: 403,
            details: {
                capability: opts.capability,
                actionName: opts.actionName,
                sourceMachineId,
                deniedMachineIds: askIds,
                agent,
                reason: approval.reason ?? 'user_denied',
            },
        },
    );
}
