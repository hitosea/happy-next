import { describe, expect, it } from 'vitest';
import {
    isUsageSlashCommandInput,
    resolveSessionAccountUsageSupport,
    resolveSessionUsageProvider,
    selectActiveQuotaSessions,
    shouldShowUsageCommand,
} from './usageCommandGate';

describe('usageCommandGate', () => {
    it('matches /usage slash command input accurately', () => {
        expect(isUsageSlashCommandInput('/usage')).toBe(true);
        expect(isUsageSlashCommandInput('  /USAGE  ')).toBe(true);
        expect(isUsageSlashCommandInput('/usage refresh')).toBe(true);
        expect(isUsageSlashCommandInput('/usage2')).toBe(false);
        expect(isUsageSlashCommandInput('check /usage')).toBe(false);
        expect(isUsageSlashCommandInput('')).toBe(false);
    });

    it('resolves canonical providers from metadata', () => {
        expect(resolveSessionUsageProvider({ path: '/p', host: 'h', flavor: 'codex' })).toBe('codex');
        expect(resolveSessionUsageProvider({ path: '/p', host: 'h', flavor: 'antigravity' })).toBe('antigravity');
        expect(resolveSessionUsageProvider({ path: '/p', host: 'h', flavor: 'claude' })).toBe('claude');
        expect(resolveSessionUsageProvider({ path: '/p', host: 'h', flavor: 'deepseek' })).toBe('deepseek');
        expect(resolveSessionUsageProvider({ path: '/p', host: 'h', flavor: 'qodercn' })).toBe('qoder');
        expect(resolveSessionUsageProvider({ path: '/p', host: 'h', flavor: 'gemini' })).toBe('gemini');
    });

    it('enables /usage for Codex, Antigravity, Claude, and DeepSeek API Key mode only', () => {
        expect(shouldShowUsageCommand({ path: '/p', host: 'h', flavor: 'codex' })).toBe(true);
        expect(shouldShowUsageCommand({ path: '/p', host: 'h', flavor: 'antigravity' })).toBe(true);
        expect(shouldShowUsageCommand({ path: '/p', host: 'h', flavor: 'claude' })).toBe(true);

        // DeepSeek defaults to unsupported until CLI reports supportsAccountUsage=true (API key mode)
        expect(shouldShowUsageCommand({ path: '/p', host: 'h', flavor: 'deepseek' })).toBe(false);
        expect(
            shouldShowUsageCommand(
                { path: '/p', host: 'h', flavor: 'deepseek' },
                { supportsAccountUsage: false, accountUsageMode: 'unsupported' },
            ),
        ).toBe(false);
        expect(
            shouldShowUsageCommand(
                { path: '/p', host: 'h', flavor: 'deepseek' },
                { supportsAccountUsage: true, accountUsageMode: 'live-pull' },
            ),
        ).toBe(true);

        // Qoder, Qoder CN, Gemini remain unsupported
        expect(shouldShowUsageCommand({ path: '/p', host: 'h', flavor: 'qoder' })).toBe(false);
        expect(shouldShowUsageCommand({ path: '/p', host: 'h', flavor: 'qodercn' })).toBe(false);
        expect(shouldShowUsageCommand({ path: '/p', host: 'h', flavor: 'gemini' })).toBe(false);
    });

    it('respects explicit CLI capabilities over flavor defaults', () => {
        const res = resolveSessionAccountUsageSupport(
            { path: '/p', host: 'h', flavor: 'claude' },
            { supportsAccountUsage: true, accountUsageMode: 'passive-stream' },
        );
        expect(res).toEqual({
            supported: true,
            mode: 'passive-stream',
            provider: 'claude',
        });

        const disabled = resolveSessionAccountUsageSupport(
            { path: '/p', host: 'h', flavor: 'codex' },
            { supportsAccountUsage: false, accountUsageMode: 'unsupported' },
        );
        expect(disabled).toEqual({
            supported: false,
            mode: 'unsupported',
            provider: 'codex',
        });
    });

    it('selects latest online supported session per provider for /settings/usage', () => {
        const makeSession = (id: string, flavor: string, presence: 'online' | number, activeAt: number) => ({
            id,
            seq: 1,
            createdAt: 1,
            updatedAt: activeAt,
            active: presence === 'online',
            activeAt,
            metadata: { path: '/p', host: `host-${id}`, flavor },
            metadataVersion: 1,
            agentState: null,
            agentStateVersion: 1,
            thinking: false,
            thinkingAt: 0,
            presence,
        });

        const selected = selectActiveQuotaSessions(
            {
                c1: makeSession('c1', 'claude', 'online', 100),
                c2: makeSession('c2', 'claude', 'online', 300),
                x1: makeSession('x1', 'codex', 200, 200), // offline
                a1: makeSession('a1', 'antigravity', 'online', 150),
                d1: makeSession('d1', 'deepseek', 'online', 250),
                q1: makeSession('q1', 'qoder', 'online', 400),
                g1: makeSession('g1', 'gemini', 'online', 500),
            },
            {
                d1: { capabilities: { supportsAccountUsage: true, accountUsageMode: 'live-pull' }, version: 1 },
                q1: { capabilities: { supportsAccountUsage: false, accountUsageMode: 'unsupported' }, version: 1 },
            },
        );

        expect(selected.map((s) => `${s.provider}:${s.sessionId}`)).toEqual([
            'claude:c2',
            'antigravity:a1',
            'deepseek:d1',
        ]);
    });
});
