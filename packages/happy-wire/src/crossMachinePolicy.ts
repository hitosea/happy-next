import * as z from 'zod';

/**
 * Account KV mirror key used so `happy-cli` can read the user's cross-machine
 * authorization policy even though account settings are end-to-end encrypted.
 */
export const CROSS_MACHINE_POLICY_KV_KEY = 'cross_machine_policy';

/**
 * Tool name reported in `agentState.requests` when a cross-machine policy rule
 * evaluates to `'ask'` and requires interactive user approval in the app.
 */
export const CROSS_MACHINE_AUTH_TOOL_NAME = 'CrossMachineAuth';

export const CROSS_MACHINE_ACTIONS = ['allow', 'ask', 'deny'] as const;
export const CrossMachineActionSchema = z.enum(CROSS_MACHINE_ACTIONS);
export type CrossMachineAction = z.infer<typeof CrossMachineActionSchema>;

export const CROSS_MACHINE_CAPABILITIES = ['exec', 'transfer', 'session', 'schedule'] as const;
export const CrossMachineCapabilitySchema = z.enum(CROSS_MACHINE_CAPABILITIES);
export type CrossMachineCapability = z.infer<typeof CrossMachineCapabilitySchema>;

export const CROSS_MACHINE_AGENTS = [
    'claude',
    'codex',
    'gemini',
    'antigravity',
    'deepseek',
    'qoder',
    'qodercn',
] as const;
export const CrossMachineAgentSchema = z.enum(CROSS_MACHINE_AGENTS);
export type CrossMachineAgent = z.infer<typeof CrossMachineAgentSchema>;

export const CrossMachineRuleSchema = z.object({
    id: z.string().min(1),
    enabled: z.boolean().default(true),
    /** Empty array matches any source machine. */
    sourceMachineIds: z.array(z.string().min(1)).default([]),
    /** Empty array matches any target machine. */
    targetMachineIds: z.array(z.string().min(1)).default([]),
    /** Empty array matches any agent flavor. */
    agents: z.array(CrossMachineAgentSchema).default([]),
    /** Empty array matches any cross-machine capability. */
    capabilities: z.array(CrossMachineCapabilitySchema).default([]),
    action: CrossMachineActionSchema,
    note: z.string().max(120).optional(),
});
export type CrossMachineRule = z.infer<typeof CrossMachineRuleSchema>;

export const CrossMachinePolicySchema = z.object({
    version: z.literal(1).default(1),
    defaultAction: CrossMachineActionSchema.default('allow'),
    rules: z.array(CrossMachineRuleSchema).default([]),
});
export type CrossMachinePolicy = z.infer<typeof CrossMachinePolicySchema>;

export const DEFAULT_CROSS_MACHINE_POLICY: CrossMachinePolicy = Object.freeze({
    version: 1,
    defaultAction: 'allow',
    rules: [],
});

export interface CrossMachineEvaluationRequest {
    sourceMachineId?: string | null;
    targetMachineId: string;
    agent?: string | null;
    capability: CrossMachineCapability;
}

export interface CrossMachineEvaluationResult {
    request: CrossMachineEvaluationRequest;
    action: CrossMachineAction;
    sameMachine: boolean;
    matchedRule: CrossMachineRule | null;
    /** Zero-based index of `matchedRule` in `policy.rules`, or `-1` for default / same-machine. */
    matchedIndex: number;
}

export interface CrossMachineMultiTargetResult {
    action: CrossMachineAction;
    evaluations: CrossMachineEvaluationResult[];
    deniedTargets: CrossMachineEvaluationResult[];
    askTargets: CrossMachineEvaluationResult[];
    decisiveEvaluation: CrossMachineEvaluationResult | null;
}

export interface CrossMachineAuthRequestPayload {
    sourceMachineId: string | null;
    sourceMachineLabel?: string;
    targetMachineIds: string[];
    targetMachineLabels?: Record<string, string>;
    agent: string | null;
    capability: CrossMachineCapability;
    actionName: string;
    summary: string;
    command?: string;
    fromPath?: string;
    toPath?: string;
    matchedRuleId?: string | null;
    matchedRuleIndex?: number;
    matchedRuleNote?: string;
}

const ACTION_SEVERITY: Record<CrossMachineAction, number> = {
    allow: 0,
    ask: 1,
    deny: 2,
};

/**
 * Parse a raw value into a valid `CrossMachinePolicy` with forward-compatible fallback:
 * valid `defaultAction` and valid individual rules are preserved even if an unknown/newer
 * rule entry fails validation.
 */
export function parseCrossMachinePolicy(raw: unknown): CrossMachinePolicy {
    const direct = CrossMachinePolicySchema.safeParse(raw);
    if (direct.success) {
        return direct.data;
    }
    if (!raw || typeof raw !== 'object') {
        return { version: 1, defaultAction: 'allow', rules: [] };
    }
    const obj = raw as Record<string, unknown>;
    const parsedDefault = CrossMachineActionSchema.safeParse(obj.defaultAction);
    const defaultAction: CrossMachineAction = parsedDefault.success ? parsedDefault.data : 'allow';
    const rules: CrossMachineRule[] = [];
    if (Array.isArray(obj.rules)) {
        for (const item of obj.rules) {
            const parsedRule = CrossMachineRuleSchema.safeParse(item);
            if (parsedRule.success) {
                rules.push(parsedRule.data);
            }
        }
    }
    return { version: 1, defaultAction, rules };
}

/**
 * Normalize agent identifiers (e.g. `qoder` with `qoderBuild === 'cn'` -> `'qodercn'`).
 */
export function normalizeCrossMachineAgent(
    flavor?: string | null,
    qoderBuild?: string | null,
): string | null {
    if (!flavor || typeof flavor !== 'string') {
        return null;
    }
    const normalized = flavor.trim().toLowerCase();
    if (!normalized) {
        return null;
    }
    if (normalized === 'qoder' && qoderBuild === 'cn') {
        return 'qodercn';
    }
    return normalized;
}

/**
 * Evaluate a single cross-machine operation against the ordered firewall rule list.
 * Same-machine operations always bypass the cross-machine policy (`action: 'allow'`, `sameMachine: true`).
 * Otherwise, the first enabled rule matching all non-empty dimensions wins; if none match,
 * `policy.defaultAction` applies.
 */
export function evaluateCrossMachinePolicy(
    policy: CrossMachinePolicy,
    request: CrossMachineEvaluationRequest,
): CrossMachineEvaluationResult {
    const sourceId = request.sourceMachineId?.trim() || null;
    const targetId = request.targetMachineId.trim();
    if (sourceId && targetId && sourceId === targetId) {
        return {
            request,
            action: 'allow',
            sameMachine: true,
            matchedRule: null,
            matchedIndex: -1,
        };
    }

    const agent = request.agent?.trim().toLowerCase() || null;

    for (let i = 0; i < policy.rules.length; i++) {
        const rule = policy.rules[i];
        if (!rule.enabled) {
            continue;
        }
        if (rule.sourceMachineIds.length > 0) {
            if (!sourceId || !rule.sourceMachineIds.includes(sourceId)) {
                continue;
            }
        }
        if (rule.targetMachineIds.length > 0) {
            if (!rule.targetMachineIds.includes(targetId)) {
                continue;
            }
        }
        if (rule.agents.length > 0) {
            if (!agent || !rule.agents.includes(agent as CrossMachineAgent)) {
                continue;
            }
        }
        if (rule.capabilities.length > 0) {
            if (!rule.capabilities.includes(request.capability)) {
                continue;
            }
        }
        return {
            request,
            action: rule.action,
            sameMachine: false,
            matchedRule: rule,
            matchedIndex: i,
        };
    }

    return {
        request,
        action: policy.defaultAction,
        sameMachine: false,
        matchedRule: null,
        matchedIndex: -1,
    };
}

/**
 * Evaluate multiple cross-machine legs (e.g., multi-target `exec` or dual-leg `transfer`)
 * and combine decisions using strictest precedence (`deny > ask > allow`).
 */
export function evaluateCrossMachineTargets(
    policy: CrossMachinePolicy,
    requests: CrossMachineEvaluationRequest[],
): CrossMachineMultiTargetResult {
    const evaluations = requests.map((req) => evaluateCrossMachinePolicy(policy, req));
    const deniedTargets = evaluations.filter((e) => !e.sameMachine && e.action === 'deny');
    const askTargets = evaluations.filter((e) => !e.sameMachine && e.action === 'ask');

    let action: CrossMachineAction = 'allow';
    let decisiveEvaluation: CrossMachineEvaluationResult | null = null;

    for (const evaluation of evaluations) {
        if (evaluation.sameMachine) {
            continue;
        }
        if (ACTION_SEVERITY[evaluation.action] > ACTION_SEVERITY[action]) {
            action = evaluation.action;
            decisiveEvaluation = evaluation;
        } else if (decisiveEvaluation === null && evaluation.action === action) {
            decisiveEvaluation = evaluation;
        }
    }

    return {
        action,
        evaluations,
        deniedTargets,
        askTargets,
        decisiveEvaluation,
    };
}
