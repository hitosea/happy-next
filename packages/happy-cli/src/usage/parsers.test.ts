import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { constants, zstdCompressSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
    parseAntigravityUsageFile,
    parseClaudeUsageFile,
    parseCodexUsageFile,
    parseDeepSeekUsageFile,
    parseGeminiUsageFile,
    parseQoderUsageFile,
} from './parsers';
import { scanLocalUsage } from './scanner';

describe('usage log parsers', () => {
    let tempDir: string;

    beforeEach(() => {
        tempDir = mkdtempSync(join(tmpdir(), 'happy-usage-parsers-'));
    });

    afterEach(() => {
        rmSync(tempDir, { recursive: true, force: true });
    });

    it('deduplicates Claude streaming multi-block assistant lines by requestId+message.id keeping the last chunk', async () => {
        const file = join(tempDir, 'claude.jsonl');
        const ts1 = '2026-11-30T08:15:00.000Z';
        const ts2 = '2026-11-30T08:15:05.000Z';
        const ts3 = '2026-11-30T09:05:00.000Z';
        const lines = [
            // Thinking block chunk (partial output_tokens)
            JSON.stringify({
                type: 'assistant',
                timestamp: ts1,
                requestId: 'req_1',
                message: { id: 'msg_1', usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 100, cache_read_input_tokens: 500 } },
            }),
            // Final text block chunk for SAME requestId + message.id (must replace previous, NOT add)
            JSON.stringify({
                type: 'assistant',
                timestamp: ts2,
                requestId: 'req_1',
                message: { id: 'msg_1', usage: { input_tokens: 10, output_tokens: 80, cache_creation_input_tokens: 100, cache_read_input_tokens: 500 } },
            }),
            // Second distinct request in next hour
            JSON.stringify({
                type: 'assistant',
                timestamp: ts3,
                requestId: 'req_2',
                message: { id: 'msg_2', usage: { input_tokens: 20, output_tokens: 40, cache_creation_input_tokens: 0, cache_read_input_tokens: 600 } },
            }),
            // User line should be ignored
            JSON.stringify({ type: 'user', timestamp: ts3, message: { role: 'user', content: 'hi' } }),
        ];
        writeFileSync(file, `${lines.join('\n')}\n`);

        const result = await parseClaudeUsageFile(file, 0);
        const h8 = String(Math.floor(Date.parse(ts1) / 3_600_000) * 3600);
        const h9 = String(Math.floor(Date.parse(ts3) / 3_600_000) * 3600);

        expect(result[h8]).toEqual({
            total: 690,
            input: 10,
            output: 80,
            cache_creation: 100,
            cache_read: 500,
            reasoning: 0,
        });
        expect(result[h9]).toEqual({
            total: 660,
            input: 20,
            output: 40,
            cache_creation: 0,
            cache_read: 600,
            reasoning: 0,
        });
    });

    it('computes monotonic Codex deltas, skips duplicate token_count events, and normalizes cached/reasoning tokens', async () => {
        const file = join(tempDir, 'codex.jsonl');
        const ts1 = '2026-11-30T10:01:00.000Z';
        const ts2 = '2026-11-30T10:02:00.000Z';
        const ts3 = '2026-11-30T10:03:00.000Z';
        const lines = [
            JSON.stringify({
                timestamp: ts1,
                type: 'event_msg',
                payload: {
                    type: 'token_count',
                    info: {
                        total_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 100, reasoning_output_tokens: 40, total_tokens: 1100 },
                        last_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 100, reasoning_output_tokens: 40, total_tokens: 1100 },
                    },
                },
            }),
            // Exact duplicate token_count notification — must be skipped!
            JSON.stringify({
                timestamp: ts2,
                type: 'event_msg',
                payload: {
                    type: 'token_count',
                    info: {
                        total_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 100, reasoning_output_tokens: 40, total_tokens: 1100 },
                        last_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 100, reasoning_output_tokens: 40, total_tokens: 1100 },
                    },
                },
            }),
            // Next turn delta: +500 raw input (400 cached, 50 cache_write), +60 output (10 reasoning)
            JSON.stringify({
                timestamp: ts3,
                type: 'event_msg',
                payload: {
                    type: 'token_count',
                    info: {
                        total_token_usage: { input_tokens: 1500, cached_input_tokens: 600, cache_write_input_tokens: 50, output_tokens: 160, reasoning_output_tokens: 50, total_tokens: 1660 },
                        last_token_usage: { input_tokens: 500, cached_input_tokens: 400, cache_write_input_tokens: 50, output_tokens: 60, reasoning_output_tokens: 10, total_tokens: 560 },
                    },
                },
            }),
        ];
        writeFileSync(file, `${lines.join('\n')}\n`);

        const result = await parseCodexUsageFile(file, 0);
        const h10 = String(Math.floor(Date.parse(ts1) / 3_600_000) * 3600);
        // Turn 1: input=800, cache_read=200, cache_creation=0, output=60, reasoning=40 (total=1100)
        // Turn 2: input=50, cache_read=400, cache_creation=50, output=50, reasoning=10 (total=560)
        expect(result[h10]).toEqual({
            total: 1660,
            input: 850,
            output: 110,
            cache_creation: 50,
            cache_read: 600,
            reasoning: 50,
        });
    });

    it('handles Codex paginated history_base rollouts without double-counting parent totals', async () => {
        const file = join(tempDir, 'codex-fork.jsonl');
        const ts = '2026-11-30T11:10:00.000Z';
        const lines = [
            JSON.stringify({ type: 'session_meta', payload: { history_mode: 'paginated', history_base: { thread_id: 'parent', end_byte_offset: 1234 } } }),
            JSON.stringify({
                timestamp: ts,
                type: 'event_msg',
                payload: {
                    type: 'token_count',
                    info: {
                        // Cumulative includes 5000 from parent rollout, only 300 in this turn
                        total_token_usage: { input_tokens: 5200, cached_input_tokens: 4000, output_tokens: 300, reasoning_output_tokens: 0, total_tokens: 5500 },
                        last_token_usage: { input_tokens: 200, cached_input_tokens: 100, output_tokens: 100, reasoning_output_tokens: 0, total_tokens: 300 },
                    },
                },
            }),
        ];
        writeFileSync(file, `${lines.join('\n')}\n`);

        const result = await parseCodexUsageFile(file, 0);
        const h11 = String(Math.floor(Date.parse(ts) / 3_600_000) * 3600);
        expect(result[h11]).toEqual({
            total: 300,
            input: 100,
            output: 100,
            cache_creation: 0,
            cache_read: 100,
            reasoning: 0,
        });
    });

    it('parses Gemini JSONL including $set rewrites and separates cached from input and thoughts into reasoning', async () => {
        const file = join(tempDir, 'session-2026-11-30-abc12345.jsonl');
        const ts = '2026-11-30T12:30:00.000Z';
        const lines = [
            JSON.stringify({
                type: 'gemini',
                id: 'g1',
                timestamp: ts,
                tokens: { input: 11178, output: 1, cached: 8142, thoughts: 209, tool: 0, total: 11388 },
            }),
            // Rewritten snapshot containing same id g1 plus new g2
            JSON.stringify({
                $set: {
                    messages: [
                        { type: 'gemini', id: 'g1', timestamp: ts, tokens: { input: 11178, output: 1, cached: 8142, thoughts: 209, tool: 0, total: 11388 } },
                        { type: 'gemini', id: 'g2', timestamp: ts, tokens: { input: 1000, output: 50, cached: 600, thoughts: 100, tool: 10, total: 1160 } },
                    ],
                },
            }),
        ];
        writeFileSync(file, `${lines.join('\n')}\n`);

        const result = await parseGeminiUsageFile(file, 0);
        const h12 = String(Math.floor(Date.parse(ts) / 3_600_000) * 3600);
        // g1: input=3036, cache_read=8142, output=1, reasoning=209 (total=11388)
        // g2: input=400, cache_read=600, output=60, reasoning=100 (total=1160)
        expect(result[h12]).toEqual({
            total: 12548,
            input: 3436,
            output: 61,
            cache_creation: 0,
            cache_read: 8742,
            reasoning: 309,
        });
    });

    it('parses Antigravity transcript.jsonl deduplicating by step_index', async () => {
        const file = join(tempDir, 'transcript.jsonl');
        const ts = '2026-11-30T13:45:00Z';
        const lines = [
            JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: ts, input_tokens: 1500, cache_read_tokens: 500, output_tokens: 200 }),
            JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: ts, input_tokens: 1500, cache_read_tokens: 500, output_tokens: 250 }),
            JSON.stringify({ step_index: 2, type: 'USER_INPUT', created_at: ts }),
        ];
        writeFileSync(file, `${lines.join('\n')}\n`);

        const result = await parseAntigravityUsageFile(file, 0);
        const h13 = String(Math.floor(Date.parse(ts) / 3_600_000) * 3600);
        expect(result[h13]).toEqual({
            total: 2250,
            input: 1500,
            output: 250,
            cache_creation: 0,
            cache_read: 500,
            reasoning: 0,
        });
    });

    it('parses DeepSeek zstd session log and normalizes cacheRead/cacheWrite out of inputTokens', async () => {
        const file = join(tempDir, 'session.v4.jsonl.zstd');
        const tsMs = Date.parse('2026-11-30T14:20:00.000Z');
        const frame = (rows: object[]) =>
            zstdCompressSync(Buffer.from(rows.map((row) => `${JSON.stringify(row)}\n`).join('')), {
                params: { [constants.ZSTD_c_checksumFlag]: 1 },
            });
        writeFileSync(
            file,
            Buffer.concat([
                frame([{ type: 'session', version: 4, id: 's1' }]),
                frame([
                    {
                        seq: 2,
                        type: 'assistant/message',
                        time: tsMs,
                        data: { usage: { inputTokens: 200, outputTokens: 50, cacheReadTokens: 80, cacheWriteTokens: 20, totalTokens: 250 } },
                    },
                ]),
            ]),
        );

        const result = await parseDeepSeekUsageFile(file, 0);
        const h14 = String(Math.floor(tsMs / 3_600_000) * 3600);
        expect(result[h14]).toEqual({
            total: 250,
            input: 100,
            output: 50,
            cache_creation: 20,
            cache_read: 80,
            reasoning: 0,
        });
    });

    it('parses Qoder transcripts deduplicating by usage.request_id and skipping zero-usage lines', async () => {
        const file = join(tempDir, 'qoder.jsonl');
        const ts = '2026-11-30T15:10:00.000Z';
        const lines = [
            JSON.stringify({
                type: 'assistant',
                timestamp: ts,
                message: { id: 'm1', usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
            }),
            JSON.stringify({
                type: 'assistant',
                timestamp: ts,
                message: { id: 'm2', usage: { request_id: 'r1', input_tokens: 1000, output_tokens: 10, cache_read_input_tokens: 400, cache_creation_input_tokens: 0 } },
            }),
            JSON.stringify({
                type: 'assistant',
                timestamp: ts,
                message: { id: 'm2', usage: { request_id: 'r1', input_tokens: 1000, output_tokens: 120, cache_read_input_tokens: 400, cache_creation_input_tokens: 0 } },
            }),
        ];
        writeFileSync(file, `${lines.join('\n')}\n`);

        const result = await parseQoderUsageFile(file, 0);
        const h15 = String(Math.floor(Date.parse(ts) / 3_600_000) * 3600);
        expect(result[h15]).toEqual({
            total: 1520,
            input: 1000,
            output: 120,
            cache_creation: 0,
            cache_read: 400,
            reasoning: 0,
        });
    });
});

describe('scanLocalUsage incremental cache', () => {
    let tempHome: string;

    beforeEach(() => {
        tempHome = mkdtempSync(join(tmpdir(), 'happy-usage-scan-'));
    });

    afterEach(() => {
        rmSync(tempHome, { recursive: true, force: true });
    });

    it('discovers files across providers, caches unchanged files, and reports only changed buckets', async () => {
        const claudeDir = join(tempHome, '.claude', 'projects', 'demo');
        const antigravityDir = join(tempHome, '.gemini', 'antigravity-cli', 'brain', 'conv-1', '.system_generated', 'logs');
        mkdirSync(claudeDir, { recursive: true });
        mkdirSync(antigravityDir, { recursive: true });

        const claudeFile = join(claudeDir, 's1.jsonl');
        const ts = '2026-11-30T16:10:00.000Z';
        writeFileSync(
            claudeFile,
            `${JSON.stringify({
                type: 'assistant',
                timestamp: ts,
                requestId: 'req_a',
                message: { id: 'msg_a', usage: { input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 200 } },
            })}\n`,
        );
        writeFileSync(
            join(antigravityDir, 'transcript.jsonl'),
            `${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: ts, input_tokens: 300, cache_read_tokens: 100, output_tokens: 40 })}\n`,
        );

        const cachePath = join(tempHome, 'usage-scan-cache.v1.json');
        const env: NodeJS.ProcessEnv = { HOME: tempHome };

        // First scan parses both files and returns 2 changed buckets
        const first = await scanLocalUsage({ homeDir: tempHome, env, cachePath });
        expect(first.stats.totalFiles).toBe(2);
        expect(first.stats.parsedFiles).toBe(2);
        expect(first.stats.cachedFiles).toBe(0);
        expect(first.changedBuckets).toHaveLength(2);
        await first.commitCache(first.changedBuckets);

        // Second scan reuses cache with 0 parsed files and 0 changed buckets
        const second = await scanLocalUsage({ homeDir: tempHome, env, cachePath });
        expect(second.stats.totalFiles).toBe(2);
        expect(second.stats.parsedFiles).toBe(0);
        expect(second.stats.cachedFiles).toBe(2);
        expect(second.changedBuckets).toHaveLength(0);

        // Appending a new Claude message re-parses only that file and flags only the affected Claude bucket
        writeFileSync(
            claudeFile,
            `${JSON.stringify({
                type: 'assistant',
                timestamp: ts,
                requestId: 'req_a',
                message: { id: 'msg_a', usage: { input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 200 } },
            })}\n${JSON.stringify({
                type: 'assistant',
                timestamp: ts,
                requestId: 'req_b',
                message: { id: 'msg_b', usage: { input_tokens: 50, output_tokens: 25, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
            })}\n`,
        );

        const third = await scanLocalUsage({ homeDir: tempHome, env, cachePath });
        expect(third.stats.parsedFiles).toBe(1);
        expect(third.stats.cachedFiles).toBe(1);
        expect(third.changedBuckets).toHaveLength(1);
        expect(third.changedBuckets[0].provider).toBe('claude');
        expect(third.changedBuckets[0].tokens.total).toBe(425);
        await third.commitCache(third.changedBuckets);

        // Appending a final streaming chunk for SAME requestId+message.id (req_b:msg_b) across a byte-offset
        // boundary must replace the previous chunk's output_tokens instead of double-counting it
        writeFileSync(
            claudeFile,
            `${JSON.stringify({
                type: 'assistant',
                timestamp: ts,
                requestId: 'req_a',
                message: { id: 'msg_a', usage: { input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 200 } },
            })}\n${JSON.stringify({
                type: 'assistant',
                timestamp: ts,
                requestId: 'req_b',
                message: { id: 'msg_b', usage: { input_tokens: 50, output_tokens: 25, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
            })}\n${JSON.stringify({
                type: 'assistant',
                timestamp: ts,
                requestId: 'req_b',
                message: { id: 'msg_b', usage: { input_tokens: 50, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
            })}\n`,
        );

        const fourth = await scanLocalUsage({ homeDir: tempHome, env, cachePath });
        expect(fourth.changedBuckets).toHaveLength(1);
        expect(fourth.changedBuckets[0].tokens).toEqual({
            total: 500,
            input: 150,
            output: 150,
            cache_creation: 0,
            cache_read: 200,
            reasoning: 0,
        });
    });
});
