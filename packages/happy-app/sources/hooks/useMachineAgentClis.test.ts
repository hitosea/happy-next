import { describe, expect, it, vi } from 'vitest';

vi.mock('@/modal', () => ({ Modal: { alert: vi.fn() } }));
vi.mock('@/components/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/sync/ops', () => ({ machineUpdateAgentCli: vi.fn() }));
vi.mock('@/sync/storage', () => ({ storage: { getState: () => ({ machines: {} }), subscribe: () => () => {} } }));
vi.mock('@/text', () => ({ t: (key: string) => key }));

import {
    AGENT_CLI_SYNC_TIMEOUT_MS,
    pruneAwaitingSync,
    type AwaitingSyncEntry,
    type MachineAgentCli,
} from './useMachineAgentClis';
import type { AgentChoice } from '@/utils/agentChoice';

function cli(agent: AgentChoice, state: string, version = '1.0.0', latestVersion = '1.1.0'): MachineAgentCli {
    return { agent, state, version, latestVersion, updatable: true };
}

describe('pruneAwaitingSync', () => {
    it('holds a started update while daemonState is still idle so the Update button does not flash back', () => {
        const entries = new Map<AgentChoice, AwaitingSyncEntry>([
            ['codex', { version: '1.0.0', startedAt: 1000 }],
        ]);
        const next = pruneAwaitingSync(entries, [cli('codex', 'idle', '1.0.0', '1.1.0')], 1500, true);
        expect([...next.keys()]).toEqual(['codex']);
    });

    it('releases an entry once daemonState reports installing, queued, or failed', () => {
        const entries = new Map<AgentChoice, AwaitingSyncEntry>([
            ['claude', { version: '1.0.0', startedAt: 1000 }],
            ['codex', { version: '1.0.0', startedAt: 1000 }],
            ['gemini', { version: '1.0.0', startedAt: 1000 }],
            ['deepseek', { version: '1.0.0', startedAt: 1000 }],
        ]);
        const next = pruneAwaitingSync(
            entries,
            [
                cli('claude', 'installing'),
                cli('codex', 'queued'),
                cli('gemini', 'failed'),
                cli('deepseek', 'idle'),
            ],
            1200,
            true,
        );
        expect([...next.keys()]).toEqual(['deepseek']);
    });

    it('releases an entry when the CLI already jumped to the new version', () => {
        const entries = new Map<AgentChoice, AwaitingSyncEntry>([
            ['codex', { version: '1.0.0', startedAt: 1000 }],
        ]);
        const next = pruneAwaitingSync(entries, [cli('codex', 'idle', '1.1.0', '1.1.0')], 1500, true);
        expect(next.size).toBe(0);
    });

    it('releases entries on fallback timeout or when the machine goes offline', () => {
        const entries = new Map<AgentChoice, AwaitingSyncEntry>([
            ['codex', { version: '1.0.0', startedAt: 1000 }],
            ['gemini', { version: '1.0.0', startedAt: 6000 }],
        ]);
        const afterTimeout = pruneAwaitingSync(
            entries,
            [cli('codex', 'idle'), cli('gemini', 'idle')],
            1000 + AGENT_CLI_SYNC_TIMEOUT_MS,
            true,
        );
        expect([...afterTimeout.keys()]).toEqual(['gemini']);

        const offline = pruneAwaitingSync(entries, [cli('codex', 'idle'), cli('gemini', 'idle')], 1500, false);
        expect(offline.size).toBe(0);
    });
});
