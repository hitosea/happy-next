import { describe, expect, it, vi } from 'vitest';
import { fetchAntigravityAccountUsage, parseAntigravityUsageOutput } from './antigravityUsage';

const REALISTIC_AGY_JSON = JSON.stringify({
    conversation_id: '',
    status: 'SUCCESS',
    response: 'Gemini Models\tWeekly Limit Remaining\t80%\t2026-12-19T22:18:49Z',
    duration_seconds: 0,
    num_turns: 0,
    usage: {
        input_tokens: 0,
        output_tokens: 0,
        thinking_tokens: 0,
        cache_read_tokens: 0,
        total_tokens: 0,
    },
    command: {
        name: 'usage',
        data: {
            description: 'Within each group, models share a weekly limit and a 5-hour limit.',
            groups: [
                {
                    name: 'Gemini Models',
                    buckets: [
                        {
                            id: 'gemini-weekly',
                            name: 'Weekly Limit Remaining',
                            window: 'weekly',
                            remaining_fraction: 0.7986412,
                            reset_time: '2026-12-19T22:18:49Z',
                        },
                        {
                            id: 'gemini-5h',
                            name: 'Five Hour Limit Remaining',
                            window: '5h',
                            remaining_fraction: 0.703552,
                            reset_time: '2026-12-14T04:22:33Z',
                        },
                    ],
                },
                {
                    name: 'Claude and GPT models',
                    buckets: [
                        {
                            id: '3p-weekly',
                            name: 'Weekly Limit Remaining',
                            window: 'weekly',
                            remaining_fraction: 0.7310798,
                            reset_time: '2026-12-16T16:10:36Z',
                        },
                        {
                            id: '3p-5h',
                            name: 'Five Hour Limit Remaining',
                            window: '5h',
                            remaining_fraction: 1,
                        },
                    ],
                },
            ],
        },
    },
});

describe('antigravityUsage', () => {
    it('parses agy usage --json groups and sets AGY_CLI_DISABLE_AUTO_UPDATE=true', async () => {
        const execFn = vi.fn(async () => ({
            stdout: REALISTIC_AGY_JSON,
            stderr: '',
            exitCode: 0,
        }));

        const snapshot = await fetchAntigravityAccountUsage({
            command: '/usr/local/bin/agy',
            execFn,
            now: () => 1_797_220_000_000,
        });

        expect(execFn).toHaveBeenCalledWith(
            '/usr/local/bin/agy',
            ['usage', '--json'],
            expect.objectContaining({
                env: expect.objectContaining({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }),
            }),
        );
        expect(snapshot.provider).toBe('antigravity');
        expect(snapshot.source).toBe('cli');
        expect(snapshot.capability).toBe('live-pull');
        expect(snapshot.errorKind).toBeUndefined();
        expect(snapshot.windows).toHaveLength(4);
        expect(snapshot.windows[0]).toMatchObject({
            id: 'gemini-weekly',
            group: 'Gemini Models',
            label: 'Weekly limit',
            remainingPercent: 79.9,
            usedPercent: 20.1,
            windowDurationMins: 10_080,
            resetsAt: Date.parse('2026-12-19T22:18:49Z'),
        });
        expect(snapshot.windows[3]).toMatchObject({
            id: '3p-5h',
            group: 'Claude and GPT models',
            label: '5-hour limit',
            remainingPercent: 100,
            usedPercent: 0,
            resetsAt: null,
        });
    });

    it('rejects output when num_turns !== 0 (billing safety guardrail)', () => {
        const unsafeJson = JSON.stringify({
            status: 'SUCCESS',
            num_turns: 1,
            command: { name: 'usage', data: { groups: [] } },
        });
        const snapshot = parseAntigravityUsageOutput({
            stdout: unsafeJson,
            stderr: '',
            exitCode: 0,
        });

        expect(snapshot.errorKind).toBe('failed');
        expect(snapshot.errorMessage).toContain('num_turns=1');
        expect(snapshot.windows).toEqual([]);
    });

    it('maps notLoggedIn, cliTooOld, rateLimited, and timeout errors cleanly', () => {
        expect(
            parseAntigravityUsageOutput({
                stdout: '',
                stderr: 'Error: Authentication required. Please run agy to sign in.',
                exitCode: 1,
            }).errorKind,
        ).toBe('notLoggedIn');

        expect(
            parseAntigravityUsageOutput({
                stdout: '',
                stderr: 'error: unknown command "usage"',
                exitCode: 2,
            }).errorKind,
        ).toBe('cliTooOld');

        expect(
            parseAntigravityUsageOutput({
                stdout: '',
                stderr: 'HTTP 429 Too Many Requests',
                exitCode: 1,
            }).errorKind,
        ).toBe('rateLimited');

        expect(
            parseAntigravityUsageOutput({
                stdout: '',
                stderr: '',
                exitCode: null,
                timedOut: true,
            }).errorKind,
        ).toBe('failed');
    });
});
