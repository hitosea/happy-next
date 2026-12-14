import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { Query } from '@/claude/sdk/query';
import {
    ClaudeRateLimitCache,
    buildClaudeAccountQuotaSnapshot,
    fetchClaudeAccountUsage,
    probeClaudeAccountUsageStandalone,
} from './claudeUsage';

describe('claudeUsage', () => {
    it('caches allowed, allowed_warning, and rejected rate_limit_event windows', () => {
        const cache = new ClaudeRateLimitCache(() => 1_797_220_000_000);

        expect(cache.observeMessage({
            type: 'rate_limit_event',
            rate_limit_info: {
                status: 'allowed',
                rateLimitType: 'five_hour',
                utilization: 0.28,
                resetsAt: 1_797_222_000,
            },
        })).toBe(true);

        expect(cache.observeMessage({
            type: 'rate_limit_event',
            rate_limit_info: {
                status: 'allowed_warning',
                rateLimitType: 'seven_day',
                utilization: 0.82,
                resetsAt: 1_797_700_000,
            },
        })).toBe(true);

        expect(cache.observeMessage({
            type: 'rate_limit_event',
            rate_limit_info: {
                status: 'rejected',
                rateLimitType: 'seven_day_opus',
                resetsAt: 1_797_700_000,
            },
        })).toBe(true);

        const windows = cache.getWindows();
        expect(windows).toHaveLength(3);
        expect(windows[0]).toMatchObject({
            id: 'five_hour',
            label: '5-hour limit',
            usedPercent: 28,
            remainingPercent: 72,
            status: 'allowed',
            resetsAt: 1_797_222_000_000,
        });
        expect(windows[1]).toMatchObject({
            id: 'seven_day',
            label: 'Weekly limit',
            usedPercent: 82,
            remainingPercent: 18,
            status: 'allowed_warning',
        });
        expect(windows[2]).toMatchObject({
            id: 'seven_day_opus',
            label: 'Weekly Opus limit',
            usedPercent: 100,
            remainingPercent: 0,
            status: 'rejected',
        });
    });

    it('merges get_usage response with cached rate_limit_event windows and sessionContext', () => {
        const cache = new ClaudeRateLimitCache(() => 1_797_220_000_000);
        cache.observeMessage({
            type: 'rate_limit_event',
            rate_limit_info: {
                status: 'allowed',
                rateLimitType: 'five_hour',
                utilization: 0.31,
                resetsAt: 1_797_222_000,
            },
        });

        const snapshot = buildClaudeAccountQuotaSnapshot({
            supported: true,
            initialize: {
                capabilities: ['get_usage_detached_v1'],
                account: {
                    email: 'dev@anthropic.example',
                    subscriptionType: 'Claude Pro',
                    apiProvider: 'firstParty',
                },
            },
            usage: {
                subscription_type: 'pro',
                rate_limits_available: true,
                rate_limits: {
                    seven_day: {
                        utilization: 45,
                        resets_at: '2026-12-19T12:00:00Z',
                    },
                },
                session: {
                    total_cost_usd: 0.042,
                    total_duration_ms: 5000,
                    total_api_duration_ms: 3200,
                    model_usage: {
                        'claude-opus-4-6': {
                            inputTokens: 1200,
                            outputTokens: 300,
                        },
                    },
                },
            },
            rateLimitCache: cache,
            now: 1_797_220_100_000,
        });

        expect(snapshot.provider).toBe('claude');
        expect(snapshot.planType).toBe('Claude Pro');
        expect(snapshot.accountLabel).toBe('dev@anthropic.example');
        expect(snapshot.source).toBe('rpc');
        expect(snapshot.capability).toBe('live-pull');
        expect(snapshot.windows).toHaveLength(2);
        expect(snapshot.windows[0]).toMatchObject({ id: 'five_hour', usedPercent: 31 });
        expect(snapshot.windows[1]).toMatchObject({ id: 'seven_day', usedPercent: 45 });
        expect(snapshot.sessionContext).toMatchObject({
            totalCostUsd: 0.042,
            inputTokens: 1200,
            outputTokens: 300,
            totalTokens: 1500,
            model: 'claude-opus-4-6',
        });
    });

    it('falls back to passive-stream when get_usage_detached_v1 is absent', () => {
        const cache = new ClaudeRateLimitCache(() => 1_797_220_000_000);
        cache.observeMessage({
            type: 'rate_limit_event',
            rate_limit_info: {
                status: 'allowed',
                rateLimitType: 'five_hour',
                utilization: 0.5,
                resetsAt: 1_797_225_000,
            },
        });

        const withCache = buildClaudeAccountQuotaSnapshot({
            supported: false,
            rateLimitCache: cache,
            now: 1_797_220_500_000,
        });
        expect(withCache.capability).toBe('passive-stream');
        expect(withCache.source).toBe('live-event');
        expect(withCache.windows).toHaveLength(1);
        expect(withCache.errorKind).toBeUndefined();

        const withoutCache = buildClaudeAccountQuotaSnapshot({
            supported: false,
            rateLimitCache: new ClaudeRateLimitCache(),
            now: 1_797_220_500_000,
        });
        expect(withoutCache.capability).toBe('passive-stream');
        expect(withoutCache.errorKind).toBe('cliTooOld');
    });

    it('returns apiKeyAuth when rate_limits_available is false', () => {
        const snapshot = buildClaudeAccountQuotaSnapshot({
            supported: true,
            usage: {
                rate_limits_available: false,
                rate_limits: null,
                session: { total_cost_usd: 0.15 },
            },
            rateLimitCache: new ClaudeRateLimitCache(),
            now: 1_797_220_000_000,
        });

        expect(snapshot.errorKind).toBe('apiKeyAuth');
        expect(snapshot.sessionContext?.totalCostUsd).toBe(0.15);
    });

    it('sends initialize then official get_usage control_request over stream-json Query', async () => {
        const childStdin = new PassThrough();
        const childStdout = new PassThrough();
        const written: any[] = [];

        childStdin.on('data', (chunk: Buffer) => {
            for (const line of chunk.toString().split('\n').filter(Boolean)) {
                const req = JSON.parse(line);
                written.push(req);
                if (req.request.subtype === 'initialize') {
                    childStdout.write(
                        JSON.stringify({
                            type: 'control_response',
                            response: {
                                request_id: req.request_id,
                                subtype: 'success',
                                response: {
                                    capabilities: ['get_usage_detached_v1'],
                                    account: { subscriptionType: 'Claude Max' },
                                },
                            },
                        }) + '\n',
                    );
                } else if (req.request.subtype === 'get_usage') {
                    childStdout.write(
                        JSON.stringify({
                            type: 'control_response',
                            response: {
                                request_id: req.request_id,
                                subtype: 'success',
                                response: {
                                    subscription_type: 'max',
                                    rate_limits_available: true,
                                    rate_limits: {
                                        five_hour: { utilization: 12, resets_at: 1_797_225_000 },
                                    },
                                },
                            },
                        }) + '\n',
                    );
                }
            }
        });

        const q = new Query(childStdin, childStdout, Promise.resolve());
        const snapshot = await fetchClaudeAccountUsage({
            getQuery: () => q,
            rateLimitCache: new ClaudeRateLimitCache(),
            now: () => 1_797_220_000_000,
        });

        expect(written.map((w) => w.request)).toEqual([
            { subtype: 'initialize' },
            { subtype: 'get_usage', skip_behaviors: true, detached: true },
        ]);
        expect(q.supportsDetachedUsage()).toBe(true);
        expect(snapshot.planType).toBe('Claude Max');
        expect(snapshot.windows[0]).toMatchObject({
            id: 'five_hour',
            usedPercent: 12,
            remainingPercent: 88,
        });

        childStdout.end();
    });

    it('classifies real errors and initialize===null via error path instead of cliTooOld', () => {
        const spawnFailure = buildClaudeAccountQuotaSnapshot({
            supported: false,
            initialize: null,
            error: 'Failed to start Claude CLI for usage query: spawn claude ENOENT',
            rateLimitCache: new ClaudeRateLimitCache(),
            now: 1_797_220_000_000,
        });
        expect(spawnFailure.errorKind).toBe('failed');
        expect(spawnFailure.errorMessage).toContain('ENOENT');

        const authFailure = buildClaudeAccountQuotaSnapshot({
            supported: false,
            initialize: null,
            error: 'Unauthorized (401): Please login first',
            rateLimitCache: new ClaudeRateLimitCache(),
            now: 1_797_220_000_000,
        });
        expect(authFailure.errorKind).toBe('notLoggedIn');

        const nullInitWithoutError = buildClaudeAccountQuotaSnapshot({
            supported: false,
            initialize: null,
            rateLimitCache: new ClaudeRateLimitCache(),
            now: 1_797_220_000_000,
        });
        expect(nullInitWithoutError.errorKind).toBe('failed');
        expect(nullInitWithoutError.errorMessage).toBeTruthy();

        const realLegacyCli = buildClaudeAccountQuotaSnapshot({
            supported: false,
            initialize: { capabilities: [] },
            rateLimitCache: new ClaudeRateLimitCache(),
            now: 1_797_220_000_000,
        });
        expect(realLegacyCli.errorKind).toBe('cliTooOld');
    });

    it('returns failed (not cliTooOld) when live Query.initialize() times out during fetchClaudeAccountUsage', async () => {
        const childStdin = new PassThrough();
        const childStdout = new PassThrough();
        const q = new Query(childStdin, childStdout, Promise.resolve());

        const snapshot = await fetchClaudeAccountUsage({
            getQuery: () => q,
            rateLimitCache: new ClaudeRateLimitCache(),
            timeoutMs: 50,
            now: () => 1_797_220_000_000,
        });

        expect(snapshot.errorKind).toBe('failed');
        expect(snapshot.errorMessage).toContain('initialize timed out or failed');
        childStdout.end();
    });

    it('returns aborted immediately before spawning when signal is already aborted', async () => {
        const controller = new AbortController();
        controller.abort();

        const result = await probeClaudeAccountUsageStandalone({
            claudeExecutable: '/definitely/nonexistent/claude-binary',
            signal: controller.signal,
        });

        expect(result).toEqual({
            supported: false,
            initialize: null,
            usage: null,
            error: 'Claude usage query aborted.',
        });
    });

    it('launches .cjs executable via process.execPath and survives immediate child exit without stdin EPIPE crash', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'happy-claude-usage-'));
        try {
            // 1. Valid .cjs fake Claude CLI implementing stream-json initialize -> get_usage
            const okScript = join(dir, 'fake-claude-ok.cjs');
            writeFileSync(
                okScript,
                `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.request && msg.request.subtype === 'initialize') {
    process.stdout.write(JSON.stringify({
      type: 'control_response',
      response: {
        request_id: msg.request_id,
        subtype: 'success',
        response: { capabilities: ['get_usage_detached_v1'], account: { subscriptionType: 'pro' } },
      },
    }) + '\\n');
  } else if (msg.request && msg.request.subtype === 'get_usage') {
    process.stdout.write(JSON.stringify({
      type: 'control_response',
      response: {
        request_id: msg.request_id,
        subtype: 'success',
        response: {
          subscription_type: 'pro',
          rate_limits_available: true,
          rate_limits: { five_hour: { utilization: 25, resets_at: 1797225000 } },
        },
      },
    }) + '\\n');
  }
});
`,
            );

            const okResult = await probeClaudeAccountUsageStandalone({
                claudeExecutable: okScript,
                timeoutMs: 5000,
            });
            expect(okResult.error).toBeUndefined();
            expect(okResult.supported).toBe(true);
            expect(okResult.usage?.rate_limits?.five_hour?.utilization).toBe(25);

            // 2. Nonexistent binary triggers spawn error + stdin EPIPE without crashing the process
            const missingResult = await probeClaudeAccountUsageStandalone({
                claudeExecutable: join(dir, 'does-not-exist-binary'),
                timeoutMs: 5000,
            });
            expect(missingResult.supported).toBe(false);
            expect(missingResult.initialize).toBeNull();
            expect(missingResult.error).toContain('Failed to start Claude CLI');

            // 3. .cjs script that exits immediately with stderr (closes stdin early) without crashing
            const crashScript = join(dir, 'fake-claude-exit.cjs');
            writeFileSync(
                crashScript,
                `process.stderr.write('not logged in\\n'); process.exit(1);\n`,
            );
            const exitResult = await probeClaudeAccountUsageStandalone({
                claudeExecutable: crashScript,
                timeoutMs: 5000,
            });
            expect(exitResult.supported).toBe(false);
            expect(exitResult.initialize).toBeNull();
            expect(exitResult.error).toContain('not logged in');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
