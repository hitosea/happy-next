import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentCliStatus } from '@/api/types';

type Deferred = { promise: Promise<void>; resolve: () => void; reject: (err: Error) => void };
function deferred(): Deferred {
    let resolve!: () => void;
    let reject!: (err: Error) => void;
    const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

const env = vi.hoisted(() => ({
    executables: new Set<string>(),
    versions: {} as Record<string, string>,
    latest: {} as Record<string, string>,
    lockFree: true,
    lockAcquires: 0,
    lockReleases: 0,
    installOrder: [] as string[],
    installGates: {} as Record<string, Deferred>,
    installErrors: {} as Record<string, string>,
}));

vi.mock('node:fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:fs')>();
    return {
        ...actual,
        existsSync: (p: string) => env.executables.has(p),
    };
});
vi.mock('node:fs/promises', () => ({
    readFile: async () => { throw new Error('ENOENT'); },
    realpath: async (p: string) => {
        if (p.endsWith('/codex')) return '/usr/local/lib/node_modules/@openai/codex/bin/codex.js';
        if (p.endsWith('/gemini')) return '/usr/local/lib/node_modules/@google/gemini-cli/dist/index.js';
        if (p.endsWith('/dsh')) return '/usr/local/lib/node_modules/@deepseek-ai/dsh/bin/dsh.js';
        return p;
    },
}));
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn() } }));
vi.mock('@/persistence', () => ({ readSettings: async () => ({}) }));
vi.mock('@/agentModels/listAgentModels', () => ({ markAgentModelsStale: vi.fn() }));
vi.mock('@/antigravity/constants', () => ({ resolveAntigravityCommand: () => 'agy' }));
vi.mock('@/deepseek/constants', () => ({
    resolveDeepSeekCommand: () => env.executables.has('/usr/local/bin/dsh') ? '/usr/local/bin/dsh' : 'dsh',
}));
vi.mock('@/qoder/constants', () => ({ resolveQoderCommand: () => 'qodercli' }));
vi.mock('@/update/cliUpdate', async (importOriginal) => {
    const original = await importOriginal<typeof import('@/update/cliUpdate')>();
    return {
        compareVersions: original.compareVersions,
        detectPackageManager: () => 'npm',
        getUpgradeCommand: original.getUpgradeCommand,
        checkAutoUpdateSupport: async () => ({ supported: true, packageManager: 'npm', sudo: false }),
        fetchLatestVersion: async (pkg: string) => env.latest[pkg] ?? null,
        acquireUpdateLock: async () => {
            if (!env.lockFree) return null;
            env.lockAcquires++;
            return async () => {
                env.lockReleases++;
            };
        },
        run: async (command: string, args: string[]) => {
            if (args[0] === '--version') {
                return env.versions[command] ?? '';
            }
            return '';
        },
        installLatest: async (_pm: string, _sudo: boolean, pkg: string) => {
            env.installOrder.push(pkg);
            const gate = env.installGates[pkg];
            if (gate) await gate.promise;
            if (env.installErrors[pkg]) throw new Error(env.installErrors[pkg]);
            if (pkg === '@openai/codex') env.versions['/usr/local/bin/codex'] = env.latest[pkg]!;
            if (pkg === '@google/gemini-cli') env.versions['/usr/local/bin/gemini'] = env.latest[pkg]!;
            if (pkg === '@deepseek-ai/dsh') env.versions['/usr/local/bin/dsh'] = env.latest[pkg]!;
        },
    };
});

import { startAgentCliUpdater } from './agentCliUpdater';

async function flushMicrotasks() {
    for (let i = 0; i < 40; i++) await Promise.resolve();
}

describe('startAgentCliUpdater queue', () => {
    const originalPath = process.env.PATH;
    let reports: AgentCliStatus[][];
    let updater: ReturnType<typeof startAgentCliUpdater> | null;

    const latestReport = () => reports[reports.length - 1] ?? [];
    const stateOf = (agent: string) => latestReport().find((c) => c.agent === agent)?.state;

    beforeEach(() => {
        vi.useFakeTimers();
        process.env.PATH = '/usr/local/bin';
        env.executables = new Set(['/usr/local/bin/codex', '/usr/local/bin/gemini', '/usr/local/bin/dsh']);
        env.versions = {
            '/usr/local/bin/codex': '1.0.0',
            '/usr/local/bin/gemini': '1.0.0',
            '/usr/local/bin/dsh': '1.0.0',
        };
        env.latest = {
            '@openai/codex': '1.1.0',
            '@google/gemini-cli': '1.2.0',
            '@deepseek-ai/dsh': '1.3.0',
        };
        env.lockFree = true;
        env.lockAcquires = 0;
        env.lockReleases = 0;
        env.installOrder = [];
        env.installGates = {};
        env.installErrors = {};
        reports = [];
        updater = null;
    });

    afterEach(() => {
        updater?.stop();
        process.env.PATH = originalPath;
        vi.useRealTimers();
    });

    it('queues a second agent CLI update while the first is installing and runs them sequentially under one lock', async () => {
        const codexGate = deferred();
        const geminiGate = deferred();
        env.installGates['@openai/codex'] = codexGate;
        env.installGates['@google/gemini-cli'] = geminiGate;

        updater = startAgentCliUpdater({ reportStatus: (s) => reports.push(s) });
        await updater.check(0);

        const first = await updater.updateNow('codex');
        expect(first).toEqual({ status: 'started' });
        expect(stateOf('codex')).toBe('installing');
        expect(stateOf('gemini')).toBe('idle');

        // Clicking a second CLI while the first is still installing appends it to the queue
        const second = await updater.updateNow('gemini');
        expect(second).toEqual({ status: 'started' });
        expect(stateOf('codex')).toBe('installing');
        expect(stateOf('gemini')).toBe('queued');
        expect(env.installOrder).toEqual(['@openai/codex']);
        expect(env.lockAcquires).toBe(1);
        expect(env.lockReleases).toBe(0);

        // Finishing codex automatically starts gemini
        codexGate.resolve();
        await flushMicrotasks();
        expect(stateOf('codex')).toBe('idle');
        expect(stateOf('gemini')).toBe('installing');
        expect(env.installOrder).toEqual(['@openai/codex', '@google/gemini-cli']);
        expect(env.lockReleases).toBe(0);

        // Finishing gemini releases the lock once the queue is empty
        geminiGate.resolve();
        await flushMicrotasks();
        expect(stateOf('gemini')).toBe('idle');
        expect(env.lockAcquires).toBe(1);
        expect(env.lockReleases).toBe(1);
    });

    it('marks only the active CLI as installing and the rest as queued when updating all, and allows adding remaining ones mid-flight', async () => {
        const codexGate = deferred();
        const geminiGate = deferred();
        const dshGate = deferred();
        env.installGates['@openai/codex'] = codexGate;
        env.installGates['@google/gemini-cli'] = geminiGate;
        env.installGates['@deepseek-ai/dsh'] = dshGate;

        updater = startAgentCliUpdater({ reportStatus: (s) => reports.push(s) });
        await updater.check(0);

        await updater.updateNow('codex');
        expect(stateOf('codex')).toBe('installing');
        expect(stateOf('gemini')).toBe('idle');
        expect(stateOf('deepseek')).toBe('idle');

        // Triggering "update all" while codex is installing queues the remaining updatable CLIs without duplicating codex
        const allRes = await updater.updateNow();
        expect(allRes).toEqual({ status: 'started' });
        expect(stateOf('codex')).toBe('installing');
        expect(stateOf('gemini')).toBe('queued');
        expect(stateOf('deepseek')).toBe('queued');

        codexGate.resolve();
        await flushMicrotasks();
        expect(stateOf('gemini')).toBe('installing');
        expect(stateOf('deepseek')).toBe('queued');

        geminiGate.resolve();
        await flushMicrotasks();
        expect(stateOf('deepseek')).toBe('installing');

        dshGate.resolve();
        await flushMicrotasks();
        expect(env.installOrder).toEqual(['@openai/codex', '@google/gemini-cli', '@deepseek-ai/dsh']);
        expect(env.lockAcquires).toBe(1);
        expect(env.lockReleases).toBe(1);
    });

    it('continues draining queued updates even when an earlier install fails', async () => {
        const codexGate = deferred();
        const geminiGate = deferred();
        env.installGates['@openai/codex'] = codexGate;
        env.installGates['@google/gemini-cli'] = geminiGate;
        env.installErrors['@openai/codex'] = 'EACCES';

        updater = startAgentCliUpdater({ reportStatus: (s) => reports.push(s) });
        await updater.check(0);

        await updater.updateNow('codex');
        await updater.updateNow('gemini');

        codexGate.resolve();
        await flushMicrotasks();
        expect(stateOf('codex')).toBe('failed');
        expect(stateOf('gemini')).toBe('installing');

        geminiGate.resolve();
        await flushMicrotasks();
        expect(stateOf('codex')).toBe('failed');
        expect(stateOf('gemini')).toBe('idle');
        expect(env.lockReleases).toBe(1);
    });

    it('returns busy when the update lock is held by another updater (such as happy CLI self-update)', async () => {
        env.lockFree = false;
        updater = startAgentCliUpdater({ reportStatus: (s) => reports.push(s) });
        await updater.check(0);

        const res = await updater.updateNow('codex');
        expect(res).toEqual({ status: 'busy' });
        expect(stateOf('codex')).toBe('idle');
    });

    it('reports isBusy and resolves waitUntilIdle only after the full queue finishes and releases the lock', async () => {
        const codexGate = deferred();
        const geminiGate = deferred();
        env.installGates['@openai/codex'] = codexGate;
        env.installGates['@google/gemini-cli'] = geminiGate;

        updater = startAgentCliUpdater({ reportStatus: (s) => reports.push(s) });
        await updater.check(0);

        expect(updater.isBusy()).toBe(false);
        await updater.updateNow('codex');
        expect(updater.isBusy()).toBe(true);

        let idleResolved = false;
        const idlePromise = updater.waitUntilIdle().then(() => {
            idleResolved = true;
        });

        await updater.updateNow('gemini');
        codexGate.resolve();
        await flushMicrotasks();
        expect(updater.isBusy()).toBe(true);
        expect(idleResolved).toBe(false);

        geminiGate.resolve();
        await flushMicrotasks();
        await idlePromise;
        expect(updater.isBusy()).toBe(false);
        expect(idleResolved).toBe(true);
        expect(env.lockReleases).toBe(1);
    });
});
