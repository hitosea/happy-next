/**
 * Native context compaction support for Qoder (`qodercli`) and Qoder CN (`qoderclicn`).
 *
 * Over ACP, sending `/compact [instructions]` (or aliases `/compress`, `/summarize`) triggers
 * Qoder's native compactor. On success qodercli is silent on ACP and appends a
 * `system` (`subtype: 'compact_boundary'`) record followed by a `user` (`isCompactSummary: true`)
 * summary record to its JSONL transcript. On failure (such as a 403 quota error), upstream
 * qodercli currently emits a misleading `"Command /compact requires interactive UI and is not
 * available in ACP."` message that must be rewritten so users see an accurate error.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AvailableCommand } from '@agentclientprotocol/sdk';
import { findClaudeProjectId, type TranscriptStore } from '@/claude/utils/claudeSessionIndex';
import { stripAcpSessionInstructions } from '@/agent/acp/sessionInstructions';
import { QODER_SLUGS, qoderBuildOf, qoderConfigDir, resolveQoderCommand, type QoderBuild } from '@/qoder/constants';

export type QoderCompactAlias = 'compact' | 'compress' | 'summarize';

export interface QoderCompactCommandResult {
  isCompact: boolean;
  command?: QoderCompactAlias;
  instructions?: string;
  originalMessage: string;
}

export const QODER_COMPACT_COMMAND: AvailableCommand = {
  name: 'compact',
  description: 'Compact conversation history to free up context space',
  input: { hint: '[instructions]' },
};

export const QODER_COMPACT_FAILURE_MESSAGE =
  'Context compaction failed. Qoder CLI could not compact this conversation right now (for example, due to an account quota/permission error or transient API failure).';

const COMPACT_COMMAND_PATTERN = /^\/(compact|compress|summarize)(?:\s+([\s\S]*))?$/;

const UPSTREAM_INTERACTIVE_UI_COMPACT_ERROR_PATTERN =
  /Command\s+\/(?:compact|compress|summarize)\s+requires interactive UI and is not available in ACP\.?/i;

const COMPACT_NOOP_PATTERN =
  /\b(?:nothing to (?:compress|compact|summarize)|no (?:conversation|messages|history) to (?:compress|compact|summarize)|too short to (?:compress|compact|summarize)|already compacted)\b/i;

const EMBEDDED_SESSION_INSTRUCTIONS = /\s*<happy-session-instructions>[\s\S]*?<\/happy-session-instructions>\s*/g;

const SUMMARY_PREAMBLE_PATTERN =
  /^This session is being continued from a previous conversation[^\n]*\n(?:The summary below covers the earlier portion of the conversation\.\s*\n+)?\s*(?:Summary:\s*\n+)?/i;

const TRAILING_CONTINUATION_PATTERNS: readonly RegExp[] = [
  /\n+If you need specific details from before compaction[\s\S]*$/i,
  /\n+(?:Please\s+)?continue the conversation from where (?:it|we) left (?:it )?off[\s\S]*$/i,
  /\n+Resume directly\s*[—–-][\s\S]*$/i,
  /\n+The messages after this summary are the most recent messages from before compaction[\s\S]*$/i,
];

function normalizeCommandName(name: string): string {
  return name.trim().replace(/^\/+/, '');
}

/**
 * Parses `/compact`, `/compress`, or `/summarize` along with any optional instructions.
 */
export function parseQoderCompactCommand(message: string): QoderCompactCommandResult {
  const trimmed = message.trim();
  const match = trimmed.match(COMPACT_COMMAND_PATTERN);
  if (!match) {
    return { isCompact: false, originalMessage: message };
  }
  const command = match[1] as QoderCompactAlias;
  const instructions = match[2]?.trim() || undefined;
  return {
    isCompact: true,
    command,
    ...(instructions ? { instructions } : {}),
    originalMessage: trimmed,
  };
}

/**
 * Ensures `compact` is present in Qoder's advertised ACP commands and deduplicates by name.
 */
export function ensureQoderCompactCommand(commands: readonly AvailableCommand[]): AvailableCommand[] {
  const seen = new Set<string>();
  const result: AvailableCommand[] = [];
  for (const command of commands) {
    const normalized = normalizeCommandName(command.name);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(command);
  }
  if (!seen.has('compact')) {
    result.push(QODER_COMPACT_COMMAND);
  }
  return result;
}

/**
 * Returns true when text matches qodercli's upstream bug where a failed ACP compaction
 * erroneously reports that the command requires interactive UI.
 */
export function isQoderUpstreamInteractiveUiCompactError(text: string): boolean {
  return UPSTREAM_INTERACTIVE_UI_COMPACT_ERROR_PATTERN.test(text)
    || text.includes('requires interactive UI and is not available in ACP');
}

/**
 * Rewrites qodercli's misleading interactive-UI compact failure text into an accurate error.
 */
export function rewriteQoderCompactErrorText(text: string): string {
  if (isQoderUpstreamInteractiveUiCompactError(text)) {
    return QODER_COMPACT_FAILURE_MESSAGE;
  }
  return text;
}

/**
 * Returns true when qodercli declined to compact because there was nothing to compress yet.
 */
export function isQoderCompactNoopText(text: string): boolean {
  return COMPACT_NOOP_PATTERN.test(text);
}

export interface QoderTranscriptContentBlock {
  type?: string;
  text?: string;
}

export interface QoderTranscriptRecord {
  type?: string;
  subtype?: string;
  uuid?: string;
  parentUuid?: string | null;
  isSidechain?: boolean;
  isCompactSummary?: boolean;
  content?: string;
  compactMetadata?: {
    trigger?: string;
    preTokens?: number;
    postTokens?: number;
  };
  message?: {
    role?: string;
    content?: string | QoderTranscriptContentBlock[];
  };
}

export interface QoderCompactEvent {
  boundaryUuid: string;
  trigger?: string;
  summary: string | null;
}

export interface QoderCompactionsResult {
  compactions: QoderCompactEvent[];
  lastBoundaryUuid: string | null;
  hasAssistantResponseAfterLastBoundary: boolean;
}

function isCompactBoundaryRecord(record: QoderTranscriptRecord): record is QoderTranscriptRecord & { uuid: string } {
  return record.type === 'system'
    && record.subtype === 'compact_boundary'
    && !record.isSidechain
    && typeof record.uuid === 'string'
    && record.uuid.trim().length > 0;
}

function isCompactSummaryUserRecord(record: QoderTranscriptRecord): boolean {
  return record.type === 'user' && record.isCompactSummary === true && !record.isSidechain;
}

function extractRecordText(content: string | QoderTranscriptContentBlock[] | undefined): string | null {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const parts = content
    .filter((block): block is { type?: string; text: string } => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text);
  return parts.length > 0 ? parts.join('\n') : null;
}

/**
 * Extracts the main summary body from Qoder's `isCompactSummary: true` record,
 * removing the boilerplate preamble, any embedded Happy session instructions, and
 * trailing internal continuation instructions.
 */
export function formatQoderCompactSummary(raw: string): string | null {
  let cleaned = raw
    .replace(/\r\n/g, '\n')
    .replace(EMBEDDED_SESSION_INSTRUCTIONS, '\n\n')
    .trim();

  cleaned = cleaned.replace(SUMMARY_PREAMBLE_PATTERN, '').trim();

  for (const pattern of TRAILING_CONTINUATION_PATTERNS) {
    cleaned = cleaned.replace(pattern, '').trim();
  }

  cleaned = cleaned.replace(/\n{3,}/g, '\n\n').trim();
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * Finds all `compact_boundary` records written after `afterBoundaryUuid` along with their
 * formatted `isCompactSummary: true` summaries, the latest boundary UUID, and whether a
 * main-chain assistant message followed the latest boundary.
 */
export function extractQoderCompactionsAfter(
  records: readonly QoderTranscriptRecord[],
  afterBoundaryUuid: string | null,
): QoderCompactionsResult {
  let startIndex = 0;
  if (afterBoundaryUuid) {
    const afterIndex = records.findIndex(
      (record) => isCompactBoundaryRecord(record) && record.uuid === afterBoundaryUuid,
    );
    if (afterIndex >= 0) {
      startIndex = afterIndex + 1;
    }
  }

  const boundaryIndices: number[] = [];
  for (let i = startIndex; i < records.length; i++) {
    if (isCompactBoundaryRecord(records[i]!)) {
      boundaryIndices.push(i);
    }
  }

  if (boundaryIndices.length === 0) {
    return {
      compactions: [],
      lastBoundaryUuid: afterBoundaryUuid,
      hasAssistantResponseAfterLastBoundary: false,
    };
  }

  const compactions: QoderCompactEvent[] = [];
  for (let i = 0; i < boundaryIndices.length; i++) {
    const boundaryIndex = boundaryIndices[i]!;
    const nextBoundaryIndex = boundaryIndices[i + 1] ?? records.length;
    const boundary = records[boundaryIndex]! as QoderTranscriptRecord & { uuid: string };
    const segment = records.slice(boundaryIndex + 1, nextBoundaryIndex);
    const summaryRecord = segment.find(
      (record) => isCompactSummaryUserRecord(record) && record.parentUuid === boundary.uuid,
    ) ?? segment.find(isCompactSummaryUserRecord);

    const rawText = extractRecordText(summaryRecord?.message?.content);
    const summary = rawText ? formatQoderCompactSummary(rawText) : null;
    compactions.push({
      boundaryUuid: boundary.uuid,
      ...(boundary.compactMetadata?.trigger ? { trigger: boundary.compactMetadata.trigger } : {}),
      summary,
    });
  }

  const lastBoundaryIndex = boundaryIndices[boundaryIndices.length - 1]!;
  const lastBoundaryUuid = (records[lastBoundaryIndex]! as QoderTranscriptRecord & { uuid: string }).uuid;
  const hasAssistantResponseAfterLastBoundary = records
    .slice(lastBoundaryIndex + 1)
    .some((record) => record.type === 'assistant' && !record.isSidechain);

  return {
    compactions,
    lastBoundaryUuid,
    hasAssistantResponseAfterLastBoundary,
  };
}

function resolveQoderTranscriptStore(build: QoderBuild = qoderBuildOf(resolveQoderCommand())): TranscriptStore {
  return {
    configDir: qoderConfigDir(build),
    cacheFileName: `${QODER_SLUGS[build]}-session-metadata-cache.json`,
    cleanUserText: stripAcpSessionInstructions,
  };
}

async function readQoderCompactionRelevantRecords(
  sessionId: string,
  build?: QoderBuild,
): Promise<QoderTranscriptRecord[]> {
  const store = resolveQoderTranscriptStore(build);
  const projectId = await findClaudeProjectId(sessionId, store);
  if (!projectId) return [];
  const filePath = join(store.configDir, 'projects', projectId, `${sessionId}.jsonl`);
  const content = await readFile(filePath, 'utf8').catch(() => '');
  if (!content) return [];

  const records: QoderTranscriptRecord[] = [];
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (
      !trimmed.includes('"compact_boundary"')
      && !trimmed.includes('"isCompactSummary"')
      && !trimmed.includes('"assistant"')
    ) {
      continue;
    }
    try {
      const parsed = JSON.parse(trimmed) as QoderTranscriptRecord;
      if (parsed && typeof parsed === 'object') {
        records.push(parsed);
      }
    } catch {
      // Skip malformed or partially flushed lines.
    }
  }
  return records;
}

/**
 * Reads compactions recorded in Qoder's transcript after `afterBoundaryUuid`.
 */
export async function readQoderCompactionsAfter(
  sessionId: string,
  afterBoundaryUuid: string | null,
  build?: QoderBuild,
): Promise<QoderCompactionsResult> {
  const records = await readQoderCompactionRelevantRecords(sessionId, build);
  return extractQoderCompactionsAfter(records, afterBoundaryUuid);
}

/**
 * Returns the UUID of the latest `compact_boundary` in Qoder's transcript, or null if none exist.
 */
export async function readLatestQoderCompactBoundaryUuid(
  sessionId: string,
  build?: QoderBuild,
): Promise<string | null> {
  const records = await readQoderCompactionRelevantRecords(sessionId, build);
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i]!;
    if (isCompactBoundaryRecord(record)) {
      return record.uuid;
    }
  }
  return null;
}
