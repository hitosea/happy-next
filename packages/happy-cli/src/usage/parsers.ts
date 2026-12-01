import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import {
    addUsageTokenMetrics,
    emptyUsageTokenMetrics,
    truncateToUtcHourSeconds,
    type UsageProvider,
    type UsageTokenMetrics,
} from 'happy-wire';
import { decompressZstdFrames } from '@/deepseek/transcript';

/** Map from UTC hour Unix timestamp (seconds) to aggregated token metrics for a single file. */
export type HourlyTokenMap = Record<string, UsageTokenMetrics>;

export interface DedupeTailEntry {
    hourKey: string;
    metrics: UsageTokenMetrics;
}

export interface CodexCumulativeTotals {
    input: number;
    cached: number;
    cacheWrite: number;
    output: number;
    reasoning: number;
}

export interface IncrementalParserState {
    byteOffset: number;
    /** Recent dedupe keys for Claude / Qoder / Antigravity so streaming chunks spanning two scans update cleanly. */
    tailEntries?: Record<string, DedupeTailEntry>;
    /** Carried-over cumulative totals for append-only Codex rollout files. */
    codexPrevTotal?: CodexCumulativeTotals | null;
    codexHasHistoryBase?: boolean;
}

export interface IncrementalParseResult {
    buckets: HourlyTokenMap;
    state?: IncrementalParserState;
}

const STREAM_HIGH_WATER_MARK = 1024 * 1024; // 1 MiB
const MAX_TAIL_ENTRIES = 128;

const NEEDLE_USAGE = Buffer.from('"usage"');
const NEEDLE_ASSISTANT = Buffer.from('"assistant"');
const NEEDLE_TOKEN_COUNT = Buffer.from('"token_count"');
const NEEDLE_SESSION_META = Buffer.from('"session_meta"');
const NEEDLE_HISTORY_BASE = Buffer.from('"history_base"');
const NEEDLE_TOKENS = Buffer.from('"tokens"');
const NEEDLE_INPUT_TOKENS = Buffer.from('"input_tokens"');
const NEEDLE_OUTPUT_TOKENS = Buffer.from('"output_tokens"');
const NEEDLE_CACHE_READ_TOKENS = Buffer.from('"cache_read_tokens"');

function toNonNegativeNumber(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function parseTimestampMs(value: unknown, fallbackMs: number): number {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        // Heuristic: values < 1e11 are Unix seconds, otherwise milliseconds
        return value < 1e11 ? value * 1000 : value;
    }
    if (typeof value === 'string' && value.trim().length > 0) {
        const parsed = Date.parse(value);
        if (Number.isFinite(parsed) && parsed > 0) {
            return parsed;
        }
    }
    return fallbackMs;
}

function cloneHourMap(source?: HourlyTokenMap): HourlyTokenMap {
    const out: HourlyTokenMap = {};
    if (!source) return out;
    for (const [k, v] of Object.entries(source)) {
        out[k] = { ...v };
    }
    return out;
}

function addMetricsToHourMap(map: HourlyTokenMap, hourKey: string, metrics: UsageTokenMetrics): void {
    if (metrics.total <= 0) return;
    let bucket = map[hourKey];
    if (!bucket) {
        bucket = emptyUsageTokenMetrics();
        map[hourKey] = bucket;
    }
    addUsageTokenMetrics(bucket, metrics);
}

function subtractMetricsFromHourMap(map: HourlyTokenMap, hourKey: string, metrics: UsageTokenMetrics): void {
    const bucket = map[hourKey];
    if (!bucket) return;
    bucket.input = Math.max(0, bucket.input - metrics.input);
    bucket.output = Math.max(0, bucket.output - metrics.output);
    bucket.cache_creation = Math.max(0, bucket.cache_creation - metrics.cache_creation);
    bucket.cache_read = Math.max(0, bucket.cache_read - metrics.cache_read);
    bucket.reasoning = Math.max(0, bucket.reasoning - metrics.reasoning);
    bucket.total = Math.max(0, bucket.input + bucket.output + bucket.cache_creation + bucket.cache_read + bucket.reasoning);
    if (bucket.total === 0) {
        delete map[hourKey];
    }
}

function addToHourMap(map: HourlyTokenMap, timestampMs: number, metrics: UsageTokenMetrics): void {
    if (metrics.total <= 0) return;
    const hourKey = String(truncateToUtcHourSeconds(timestampMs));
    addMetricsToHourMap(map, hourKey, metrics);
}

/**
 * Streams a file as raw Buffers starting at `startOffset` and invokes `onLine` only for lines
 * matching `filter` BEFORE decoding UTF-8. This skips multi-MB base64 image lines at native C++
 * `memmem` speed. Returns the byte offset right after the last complete `\n` processed.
 */
async function forEachMatchingBufferLine(
    filePath: string,
    startOffset: number,
    filter: (lineBuf: Buffer, isFirstLineOfFile: boolean) => boolean,
    onLine: (line: string, lineIndex: number, isFirstLineOfFile: boolean) => void,
): Promise<number> {
    return await new Promise<number>((resolve, reject) => {
        const stream = createReadStream(filePath, {
            start: startOffset,
            highWaterMark: STREAM_HIGH_WATER_MARK,
        });
        let carry: Buffer = Buffer.alloc(0);
        let consumedOffset = startOffset;
        let lineIndex = 0;

        stream.on('data', (rawChunk) => {
            const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
            const buf = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
            let pos = 0;

            while (pos < buf.length) {
                const nl = buf.indexOf(0x0a, pos);
                if (nl === -1) break;

                const lineEnd = nl > pos && buf[nl - 1] === 0x0d ? nl - 1 : nl;
                const lineBuf = buf.subarray(pos, lineEnd);
                const isFirstLineOfFile = startOffset === 0 && lineIndex === 0;

                if (lineBuf.length > 0 && filter(lineBuf, isFirstLineOfFile)) {
                    onLine(lineBuf.toString('utf8'), lineIndex, isFirstLineOfFile);
                }

                lineIndex++;
                consumedOffset += (nl - pos) + 1;
                pos = nl + 1;
            }

            carry = pos < buf.length ? Buffer.from(buf.subarray(pos)) : Buffer.alloc(0);
        });

        stream.on('end', () => {
            if (carry.length > 0) {
                const lineEnd = carry[carry.length - 1] === 0x0d ? carry.length - 1 : carry.length;
                const lineBuf = carry.subarray(0, lineEnd);
                const isFirstLineOfFile = startOffset === 0 && lineIndex === 0;
                if (lineBuf.length > 0 && filter(lineBuf, isFirstLineOfFile)) {
                    onLine(lineBuf.toString('utf8'), lineIndex, isFirstLineOfFile);
                }
            }
            // Do NOT advance consumedOffset past a trailing line without '\n', so a mid-write
            // line will be re-read cleanly once completed on the next scan.
            resolve(consumedOffset);
        });

        stream.on('error', reject);
    });
}

function pruneTailEntries(entries: Map<string, DedupeTailEntry>): Record<string, DedupeTailEntry> {
    const out: Record<string, DedupeTailEntry> = {};
    const skip = Math.max(0, entries.size - MAX_TAIL_ENTRIES);
    let idx = 0;
    for (const [k, v] of entries.entries()) {
        if (idx++ >= skip) {
            out[k] = v;
        }
    }
    return out;
}

/**
 * Parses a Claude Code or Qoder/Qoder CN JSONL transcript, supporting byte-offset incremental
 * tailing for large active files.
 *
 * A single API request can produce multiple JSONL lines (thinking, text, tool_use) sharing the
 * same `requestId`/`message.id`, where later streaming chunks carry the final `output_tokens`.
 * We deduplicate by request/message key and keep the last record.
 */
async function parseClaudeFormatFileIncremental(
    filePath: string,
    fallbackTimestampMs: number,
    options: {
        preferUsageRequestId?: boolean;
        previousBuckets?: HourlyTokenMap;
        previousState?: IncrementalParserState;
    } = {},
): Promise<IncrementalParseResult> {
    const startOffset = options.previousState?.byteOffset ?? 0;
    const buckets = startOffset > 0 ? cloneHourMap(options.previousBuckets) : {};
    const seen = new Map<string, DedupeTailEntry>(
        startOffset > 0 && options.previousState?.tailEntries
            ? Object.entries(options.previousState.tailEntries).map(([k, v]) => [k, { hourKey: v.hourKey, metrics: { ...v.metrics } }])
            : [],
    );

    const nextByteOffset = await forEachMatchingBufferLine(
        filePath,
        startOffset,
        (lineBuf) => lineBuf.includes(NEEDLE_USAGE) && lineBuf.includes(NEEDLE_ASSISTANT),
        (line, index) => {
            let record: any;
            try {
                record = JSON.parse(line);
            } catch {
                return;
            }
            if (record?.type !== 'assistant') return;
            const usage = record?.message?.usage;
            if (!usage || typeof usage !== 'object') return;

            const input = toNonNegativeNumber(usage.input_tokens);
            const output = toNonNegativeNumber(usage.output_tokens);
            const cacheCreation = toNonNegativeNumber(usage.cache_creation_input_tokens);
            const cacheRead = toNonNegativeNumber(usage.cache_read_input_tokens);
            const total = input + output + cacheCreation + cacheRead;
            if (total <= 0) return;

            const requestId = options.preferUsageRequestId
                ? (typeof usage.request_id === 'string' && usage.request_id.trim() ? usage.request_id.trim() : null)
                : (typeof record.requestId === 'string' && record.requestId.trim() ? record.requestId.trim() : null);
            const messageId = typeof record.message?.id === 'string' && record.message.id.trim()
                ? record.message.id.trim()
                : null;
            const uuid = typeof record.uuid === 'string' && record.uuid.trim() ? record.uuid.trim() : null;

            let dedupeKey: string;
            if (requestId && messageId) {
                dedupeKey = `${requestId}:${messageId}`;
            } else if (requestId) {
                dedupeKey = `req:${requestId}`;
            } else if (messageId) {
                dedupeKey = `msg:${messageId}`;
            } else if (uuid) {
                dedupeKey = `uuid:${uuid}`;
            } else {
                dedupeKey = `line:${startOffset}:${index}`;
            }

            const timestampMs = parseTimestampMs(record.timestamp, fallbackTimestampMs);
            const hourKey = String(truncateToUtcHourSeconds(timestampMs));
            const metrics: UsageTokenMetrics = {
                total,
                input,
                output,
                cache_creation: cacheCreation,
                cache_read: cacheRead,
                reasoning: 0,
            };

            const existing = seen.get(dedupeKey);
            if (existing) {
                subtractMetricsFromHourMap(buckets, existing.hourKey, existing.metrics);
                seen.delete(dedupeKey);
            }
            addMetricsToHourMap(buckets, hourKey, metrics);
            seen.set(dedupeKey, { hourKey, metrics });
        },
    );

    return {
        buckets,
        state: {
            byteOffset: nextByteOffset,
            tailEntries: pruneTailEntries(seen),
        },
    };
}

export async function parseClaudeUsageFile(filePath: string, fallbackTimestampMs: number): Promise<HourlyTokenMap> {
    return (await parseClaudeFormatFileIncremental(filePath, fallbackTimestampMs, { preferUsageRequestId: false })).buckets;
}

export async function parseQoderUsageFile(filePath: string, fallbackTimestampMs: number): Promise<HourlyTokenMap> {
    return (await parseClaudeFormatFileIncremental(filePath, fallbackTimestampMs, { preferUsageRequestId: true })).buckets;
}

function readCodexUsageObject(raw: any): CodexCumulativeTotals | null {
    if (!raw || typeof raw !== 'object') return null;
    const input = toNonNegativeNumber(raw.input_tokens);
    const cached = toNonNegativeNumber(raw.cached_input_tokens);
    const cacheWrite = toNonNegativeNumber(raw.cache_write_input_tokens);
    const output = toNonNegativeNumber(raw.output_tokens);
    const reasoning = toNonNegativeNumber(raw.reasoning_output_tokens);
    if (input === 0 && cached === 0 && cacheWrite === 0 && output === 0 && reasoning === 0) {
        return null;
    }
    return { input, cached, cacheWrite, output, reasoning };
}

function normalizeCodexDelta(delta: CodexCumulativeTotals): UsageTokenMetrics {
    const cacheRead = Math.max(0, delta.cached);
    const cacheCreation = Math.max(0, delta.cacheWrite);
    // OpenAI input_tokens includes cached_input_tokens (and cache_write_input_tokens when present)
    const input = Math.max(0, delta.input - cacheRead - cacheCreation);
    const reasoning = Math.max(0, delta.reasoning);
    // OpenAI output_tokens includes reasoning_output_tokens
    const output = Math.max(0, delta.output - reasoning);
    const total = input + output + cacheCreation + cacheRead + reasoning;
    return {
        total,
        input,
        output,
        cache_creation: cacheCreation,
        cache_read: cacheRead,
        reasoning,
    };
}

/**
 * Parses a Codex JSONL rollout file (`sessions/` or `archived_sessions/`), supporting byte-offset
 * incremental tailing.
 *
 * Codex emits `event_msg` lines with `payload.type === 'token_count'` carrying monotonic
 * `total_token_usage` and per-request `last_token_usage`. Duplicate `token_count` events repeat
 * identical totals, so we compute monotonic deltas against `total_token_usage`.
 */
async function parseCodexUsageFileIncremental(
    filePath: string,
    fallbackTimestampMs: number,
    previousBuckets?: HourlyTokenMap,
    previousState?: IncrementalParserState,
): Promise<IncrementalParseResult> {
    const startOffset = previousState?.byteOffset ?? 0;
    const result = startOffset > 0 ? cloneHourMap(previousBuckets) : {};
    let hasHistoryBase = startOffset > 0 ? Boolean(previousState?.codexHasHistoryBase) : false;
    let prevTotal: CodexCumulativeTotals | null = startOffset > 0 && previousState?.codexPrevTotal
        ? { ...previousState.codexPrevTotal }
        : null;

    const nextByteOffset = await forEachMatchingBufferLine(
        filePath,
        startOffset,
        (lineBuf, isFirstLineOfFile) =>
            lineBuf.includes(NEEDLE_TOKEN_COUNT) ||
            (isFirstLineOfFile && lineBuf.includes(NEEDLE_SESSION_META) && lineBuf.includes(NEEDLE_HISTORY_BASE)),
        (line, _index, isFirstLineOfFile) => {
            if (isFirstLineOfFile && line.includes('"session_meta"') && line.includes('"history_base"')) {
                try {
                    const meta = JSON.parse(line);
                    if (meta?.type === 'session_meta' && meta?.payload?.history_base) {
                        hasHistoryBase = true;
                    }
                } catch {
                    // ignore
                }
                return;
            }

            let record: any;
            try {
                record = JSON.parse(line);
            } catch {
                return;
            }
            if (record?.payload?.type !== 'token_count') return;
            const info = record?.payload?.info;
            if (!info || typeof info !== 'object') return;

            const curTotal = readCodexUsageObject(info.total_token_usage);
            const lastUsage = readCodexUsageObject(info.last_token_usage);
            const timestampMs = parseTimestampMs(record.timestamp, fallbackTimestampMs);

            let delta: CodexCumulativeTotals | null = null;

            if (curTotal) {
                if (!prevTotal) {
                    // If this rollout forked from a parent history_base and carried over parent's cumulative
                    // total_token_usage, use last_token_usage for the first step so we don't double-count the parent file.
                    if (
                        hasHistoryBase &&
                        lastUsage &&
                        (lastUsage.input < curTotal.input || lastUsage.output < curTotal.output)
                    ) {
                        delta = lastUsage;
                    } else {
                        delta = curTotal;
                    }
                    prevTotal = curTotal;
                } else if (curTotal.input < prevTotal.input || curTotal.output < prevTotal.output) {
                    // Unexpected counter reset (e.g. new sub-thread inside same rollout)
                    delta = lastUsage ?? curTotal;
                    prevTotal = curTotal;
                } else {
                    const d: CodexCumulativeTotals = {
                        input: curTotal.input - prevTotal.input,
                        cached: curTotal.cached - prevTotal.cached,
                        cacheWrite: curTotal.cacheWrite - prevTotal.cacheWrite,
                        output: curTotal.output - prevTotal.output,
                        reasoning: curTotal.reasoning - prevTotal.reasoning,
                    };
                    if (d.input > 0 || d.cached > 0 || d.cacheWrite > 0 || d.output > 0 || d.reasoning > 0) {
                        delta = d;
                    }
                    prevTotal = curTotal;
                }
            } else if (lastUsage) {
                delta = lastUsage;
            }

            if (delta) {
                addToHourMap(result, timestampMs, normalizeCodexDelta(delta));
            }
        },
    );

    return {
        buckets: result,
        state: {
            byteOffset: nextByteOffset,
            codexPrevTotal: prevTotal,
            codexHasHistoryBase: hasHistoryBase,
        },
    };
}

export async function parseCodexUsageFile(filePath: string, fallbackTimestampMs: number): Promise<HourlyTokenMap> {
    return (await parseCodexUsageFileIncremental(filePath, fallbackTimestampMs)).buckets;
}

function collectGeminiMessagesFromRecord(record: any): any[] {
    const out: any[] = [];
    if (!record || typeof record !== 'object') return out;
    if (Array.isArray(record.$set?.messages)) {
        out.push(...record.$set.messages);
    }
    if (Array.isArray(record.messages)) {
        out.push(...record.messages);
    }
    if (record.type === 'gemini' && record.tokens) {
        out.push(record);
    }
    return out;
}

/**
 * Parses a Gemini CLI chat recording (`session-*.jsonl` or legacy `session-*.json`).
 *
 * Verified against real Gemini CLI recordings: `tokens.input` includes `tokens.cached`, while
 * `tokens.thoughts` is reported separately from `tokens.output` (i.e. `input + output + thoughts + tool === total`).
 */
export async function parseGeminiUsageFile(filePath: string, fallbackTimestampMs: number): Promise<HourlyTokenMap> {
    const byId = new Map<string, { timestampMs: number; metrics: UsageTokenMetrics }>();
    let fallbackIndex = 0;

    const ingestMessage = (msg: any) => {
        if (!msg || typeof msg !== 'object' || msg.type !== 'gemini') return;
        const tokens = msg.tokens;
        if (!tokens || typeof tokens !== 'object') return;

        const rawInput = toNonNegativeNumber(tokens.input);
        const cacheRead = toNonNegativeNumber(tokens.cached);
        const input = Math.max(0, rawInput - cacheRead);
        const output = toNonNegativeNumber(tokens.output) + toNonNegativeNumber(tokens.tool);
        const reasoning = toNonNegativeNumber(tokens.thoughts);
        const total = input + output + cacheRead + reasoning;
        if (total <= 0) return;

        const key = typeof msg.id === 'string' && msg.id.trim() ? msg.id.trim() : `idx:${fallbackIndex++}`;
        const timestampMs = parseTimestampMs(msg.timestamp, fallbackTimestampMs);
        byId.set(key, {
            timestampMs,
            metrics: {
                total,
                input,
                output,
                cache_creation: 0,
                cache_read: cacheRead,
                reasoning,
            },
        });
    };

    if (filePath.endsWith('.json')) {
        const text = await readFile(filePath, 'utf8').catch(() => '');
        if (text.includes('"tokens"')) {
            try {
                const parsed = JSON.parse(text);
                for (const msg of collectGeminiMessagesFromRecord(parsed)) {
                    ingestMessage(msg);
                }
            } catch {
                // ignore malformed json
            }
        }
    } else {
        await forEachMatchingBufferLine(
            filePath,
            0,
            (lineBuf) => lineBuf.includes(NEEDLE_TOKENS),
            (line) => {
                try {
                    const parsed = JSON.parse(line);
                    for (const msg of collectGeminiMessagesFromRecord(parsed)) {
                        ingestMessage(msg);
                    }
                } catch {
                    // ignore malformed line
                }
            },
        );
    }

    const result: HourlyTokenMap = {};
    for (const entry of byId.values()) {
        addToHourMap(result, entry.timestampMs, entry.metrics);
    }
    return result;
}

/**
 * Parses an Antigravity (`agy`) transcript (`~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl`).
 *
 * `input_tokens` already excludes `cache_read_tokens`. Deduplicated by `step_index`.
 */
async function parseAntigravityUsageFileIncremental(
    filePath: string,
    fallbackTimestampMs: number,
    previousBuckets?: HourlyTokenMap,
    previousState?: IncrementalParserState,
): Promise<IncrementalParseResult> {
    const startOffset = previousState?.byteOffset ?? 0;
    const buckets = startOffset > 0 ? cloneHourMap(previousBuckets) : {};
    const seen = new Map<string, DedupeTailEntry>(
        startOffset > 0 && previousState?.tailEntries
            ? Object.entries(previousState.tailEntries).map(([k, v]) => [k, { hourKey: v.hourKey, metrics: { ...v.metrics } }])
            : [],
    );

    const nextByteOffset = await forEachMatchingBufferLine(
        filePath,
        startOffset,
        (lineBuf) =>
            lineBuf.includes(NEEDLE_INPUT_TOKENS) ||
            lineBuf.includes(NEEDLE_OUTPUT_TOKENS) ||
            lineBuf.includes(NEEDLE_CACHE_READ_TOKENS),
        (line) => {
            let step: any;
            try {
                step = JSON.parse(line);
            } catch {
                return;
            }
            if (typeof step?.step_index !== 'number') return;

            const input = toNonNegativeNumber(step.input_tokens);
            const output = toNonNegativeNumber(step.output_tokens);
            const cacheRead = toNonNegativeNumber(step.cache_read_tokens);
            const total = input + output + cacheRead;
            if (total <= 0) return;

            const key = String(step.step_index);
            const timestampMs = parseTimestampMs(step.created_at, fallbackTimestampMs);
            const hourKey = String(truncateToUtcHourSeconds(timestampMs));
            const metrics: UsageTokenMetrics = {
                total,
                input,
                output,
                cache_creation: 0,
                cache_read: cacheRead,
                reasoning: 0,
            };

            const existing = seen.get(key);
            if (existing) {
                subtractMetricsFromHourMap(buckets, existing.hourKey, existing.metrics);
                seen.delete(key);
            }
            addMetricsToHourMap(buckets, hourKey, metrics);
            seen.set(key, { hourKey, metrics });
        },
    );

    return {
        buckets,
        state: {
            byteOffset: nextByteOffset,
            tailEntries: pruneTailEntries(seen),
        },
    };
}

export async function parseAntigravityUsageFile(filePath: string, fallbackTimestampMs: number): Promise<HourlyTokenMap> {
    return (await parseAntigravityUsageFileIncremental(filePath, fallbackTimestampMs)).buckets;
}

/**
 * Parses a DeepSeek Harness (`dsh`) session log (`session.v*.jsonl` or `session.v*.jsonl.zstd`).
 *
 * `usage.inputTokens` includes `cacheReadTokens` and `cacheWriteTokens`, so uncached `input` is
 * normalized to `max(0, inputTokens - cacheReadTokens - cacheWriteTokens)`. Deduplicated by `seq`.
 */
export async function parseDeepSeekUsageFile(filePath: string, fallbackTimestampMs: number): Promise<HourlyTokenMap> {
    let rawText: string | null = null;
    try {
        rawText = filePath.endsWith('.zstd')
            ? decompressZstdFrames(await readFile(filePath))
            : await readFile(filePath, 'utf8');
    } catch {
        return {};
    }
    if (!rawText) return {};

    const bySeq = new Map<string, { timestampMs: number; metrics: UsageTokenMetrics }>();
    const lines = rawText.split(/\r?\n/);

    for (let index = 0; index < lines.length; index++) {
        const line = lines[index];
        if (!line || !line.includes('"assistant/message"') || !line.includes('"usage"')) continue;
        let event: any;
        try {
            event = JSON.parse(line);
        } catch {
            continue;
        }
        if (event?.type !== 'assistant/message') continue;
        const usage = event?.data?.usage;
        if (!usage || typeof usage !== 'object') continue;

        const rawInput = toNonNegativeNumber(usage.inputTokens);
        const output = toNonNegativeNumber(usage.outputTokens);
        const cacheRead = toNonNegativeNumber(usage.cacheReadTokens);
        const cacheCreation = toNonNegativeNumber(usage.cacheWriteTokens);
        const input = Math.max(0, rawInput - cacheRead - cacheCreation);
        const total = input + output + cacheCreation + cacheRead;
        if (total <= 0) continue;

        const key = typeof event.seq === 'number' ? `seq:${event.seq}` : `line:${index}`;
        const timestampMs = parseTimestampMs(event.time ?? event.timestamp ?? event.ts, fallbackTimestampMs);
        bySeq.set(key, {
            timestampMs,
            metrics: {
                total,
                input,
                output,
                cache_creation: cacheCreation,
                cache_read: cacheRead,
                reasoning: 0,
            },
        });
    }

    const result: HourlyTokenMap = {};
    for (const entry of bySeq.values()) {
        addToHourMap(result, entry.timestampMs, entry.metrics);
    }
    return result;
}

export async function parseUsageFileIncremental(
    provider: UsageProvider,
    filePath: string,
    fallbackTimestampMs: number,
    previous?: { buckets: HourlyTokenMap; state?: IncrementalParserState; size: number },
    currentSize?: number,
): Promise<IncrementalParseResult> {
    const canResume =
        previous?.state !== undefined &&
        previous.state.byteOffset > 0 &&
        currentSize !== undefined &&
        currentSize >= previous.state.byteOffset;

    const prevBuckets = canResume ? previous.buckets : undefined;
    const prevState = canResume ? previous.state : undefined;

    switch (provider) {
        case 'claude':
            return parseClaudeFormatFileIncremental(filePath, fallbackTimestampMs, {
                preferUsageRequestId: false,
                previousBuckets: prevBuckets,
                previousState: prevState,
            });
        case 'qoder':
            return parseClaudeFormatFileIncremental(filePath, fallbackTimestampMs, {
                preferUsageRequestId: true,
                previousBuckets: prevBuckets,
                previousState: prevState,
            });
        case 'codex':
            return parseCodexUsageFileIncremental(filePath, fallbackTimestampMs, prevBuckets, prevState);
        case 'antigravity':
            return parseAntigravityUsageFileIncremental(filePath, fallbackTimestampMs, prevBuckets, prevState);
        case 'gemini':
            return { buckets: await parseGeminiUsageFile(filePath, fallbackTimestampMs) };
        case 'deepseek':
            return { buckets: await parseDeepSeekUsageFile(filePath, fallbackTimestampMs) };
    }
}

export async function parseUsageFileForProvider(
    provider: UsageProvider,
    filePath: string,
    fallbackTimestampMs: number,
): Promise<HourlyTokenMap> {
    return (await parseUsageFileIncremental(provider, filePath, fallbackTimestampMs)).buckets;
}
