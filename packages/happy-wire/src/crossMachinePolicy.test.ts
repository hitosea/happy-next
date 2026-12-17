import { describe, it, expect } from 'vitest';
import {
    DEFAULT_CROSS_MACHINE_POLICY,
    evaluateCrossMachinePolicy,
    evaluateCrossMachineTargets,
    normalizeCrossMachineAgent,
    parseCrossMachinePolicy,
    type CrossMachinePolicy,
} from './crossMachinePolicy';

describe('crossMachinePolicy', () => {
    const samplePolicy: CrossMachinePolicy = {
        version: 1,
        defaultAction: 'allow',
        rules: [
            {
                id: 'r1',
                enabled: true,
                sourceMachineIds: ['m-dev'],
                targetMachineIds: ['m-prod'],
                agents: [],
                capabilities: ['exec', 'transfer'],
                action: 'deny',
                note: '禁止从开发机直接操作生产机',
            },
            {
                id: 'r2',
                enabled: false,
                sourceMachineIds: [],
                targetMachineIds: ['m-prod'],
                agents: ['claude'],
                capabilities: [],
                action: 'allow',
                note: '已停用的放行规则',
            },
            {
                id: 'r3',
                enabled: true,
                sourceMachineIds: [],
                targetMachineIds: ['m-prod'],
                agents: [],
                capabilities: [],
                action: 'ask',
                note: '其余访问生产机均需审批',
            },
            {
                id: 'r4',
                enabled: true,
                sourceMachineIds: [],
                targetMachineIds: [],
                agents: ['codex'],
                capabilities: ['schedule'],
                action: 'deny',
            },
        ],
    };

    it('defaults to allow all when rules are empty', () => {
        const res = evaluateCrossMachinePolicy(DEFAULT_CROSS_MACHINE_POLICY, {
            sourceMachineId: 'm-a',
            targetMachineId: 'm-b',
            agent: 'claude',
            capability: 'exec',
        });
        expect(res.action).toBe('allow');
        expect(res.sameMachine).toBe(false);
        expect(res.matchedRule).toBeNull();
        expect(res.matchedIndex).toBe(-1);
    });

    it('always bypasses policy for same-machine operations even when defaultAction is deny', () => {
        const strictPolicy: CrossMachinePolicy = {
            version: 1,
            defaultAction: 'deny',
            rules: [],
        };
        const res = evaluateCrossMachinePolicy(strictPolicy, {
            sourceMachineId: 'm-prod',
            targetMachineId: 'm-prod',
            agent: 'claude',
            capability: 'exec',
        });
        expect(res.action).toBe('allow');
        expect(res.sameMachine).toBe(true);
        expect(res.matchedRule).toBeNull();
    });

    it('evaluates top-down and stops at the first matching enabled rule', () => {
        const denied = evaluateCrossMachinePolicy(samplePolicy, {
            sourceMachineId: 'm-dev',
            targetMachineId: 'm-prod',
            agent: 'claude',
            capability: 'exec',
        });
        expect(denied.action).toBe('deny');
        expect(denied.matchedRule?.id).toBe('r1');
        expect(denied.matchedIndex).toBe(0);

        // Same pair, different capability falls through r1, skips disabled r2, hits r3
        const asked = evaluateCrossMachinePolicy(samplePolicy, {
            sourceMachineId: 'm-dev',
            targetMachineId: 'm-prod',
            agent: 'claude',
            capability: 'session',
        });
        expect(asked.action).toBe('ask');
        expect(asked.matchedRule?.id).toBe('r3');
        expect(asked.matchedIndex).toBe(2);
    });

    it('skips disabled rules', () => {
        const res = evaluateCrossMachinePolicy(samplePolicy, {
            sourceMachineId: 'm-mac',
            targetMachineId: 'm-prod',
            agent: 'claude',
            capability: 'exec',
        });
        expect(res.action).toBe('ask');
        expect(res.matchedRule?.id).toBe('r3');
    });

    it('requires sourceMachineId/agent to be present when a rule restricts them', () => {
        const res = evaluateCrossMachinePolicy(samplePolicy, {
            sourceMachineId: null,
            targetMachineId: 'm-prod',
            agent: null,
            capability: 'exec',
        });
        // Does not match r1 (sourceMachineIds=['m-dev']), matches r3 (wildcards)
        expect(res.action).toBe('ask');
        expect(res.matchedRule?.id).toBe('r3');
    });

    it('combines multi-target decisions using strictest precedence (deny > ask > allow)', () => {
        const combined = evaluateCrossMachineTargets(samplePolicy, [
            {
                sourceMachineId: 'm-dev',
                targetMachineId: 'm-dev', // same machine -> allow
                agent: 'claude',
                capability: 'exec',
            },
            {
                sourceMachineId: 'm-dev',
                targetMachineId: 'm-test', // default -> allow
                agent: 'claude',
                capability: 'exec',
            },
            {
                sourceMachineId: 'm-dev',
                targetMachineId: 'm-prod', // r1 -> deny
                agent: 'claude',
                capability: 'exec',
            },
        ]);
        expect(combined.action).toBe('deny');
        expect(combined.deniedTargets).toHaveLength(1);
        expect(combined.deniedTargets[0].request.targetMachineId).toBe('m-prod');
        expect(combined.decisiveEvaluation?.matchedRule?.id).toBe('r1');
    });

    it('returns ask when targets mix allow and ask', () => {
        const combined = evaluateCrossMachineTargets(samplePolicy, [
            {
                sourceMachineId: 'm-mac',
                targetMachineId: 'm-test',
                agent: 'claude',
                capability: 'exec',
            },
            {
                sourceMachineId: 'm-mac',
                targetMachineId: 'm-prod',
                agent: 'claude',
                capability: 'exec',
            },
        ]);
        expect(combined.action).toBe('ask');
        expect(combined.askTargets).toHaveLength(1);
        expect(combined.deniedTargets).toHaveLength(0);
    });

    it('parses malformed input safely while preserving valid rules', () => {
        expect(parseCrossMachinePolicy(null)).toEqual(DEFAULT_CROSS_MACHINE_POLICY);
        const partial = parseCrossMachinePolicy({
            version: 1,
            defaultAction: 'ask',
            rules: [
                { id: 'ok', enabled: true, sourceMachineIds: [], targetMachineIds: ['m1'], agents: [], capabilities: [], action: 'deny' },
                { id: '', action: 'invalid' },
            ],
        });
        expect(partial.defaultAction).toBe('ask');
        expect(partial.rules).toHaveLength(1);
        expect(partial.rules[0].id).toBe('ok');
    });

    it('normalizes qoder cn flavor to qodercn', () => {
        expect(normalizeCrossMachineAgent('qoder', 'cn')).toBe('qodercn');
        expect(normalizeCrossMachineAgent('qoder', 'intl')).toBe('qoder');
        expect(normalizeCrossMachineAgent('Claude')).toBe('claude');
        expect(normalizeCrossMachineAgent(null)).toBeNull();
    });
});
