/**
 * agy's own log of a conversation, one JSON line per step:
 * ~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl.
 *
 * Unlike the SQLite conversation it is plain JSON, with each model call's token counts, so it
 * backs the orchestrator's live preview and the usage report. A copied conversation's log only
 * has the steps taken since the copy, so the history itself is read from SQLite (sessions.ts).
 * The format is agy's internal one (verified against 1.5.16): a missing file or a line that does
 * not parse is skipped, and only costs the preview or the usage of those steps.
 */

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { userPromptText } from 'happy-wire';
import { stripAcpSessionInstructions } from '@/agent/acp/sessionInstructions';
import { antigravityConversationsDir, readAntigravitySessionPreviewFromDb } from '@/antigravity/sessions';
import type { SessionPreviewMessage } from '@/gemini/utils/sessionReader';

export interface AntigravityTranscriptStep {
  step_index: number;
  type: string;
  created_at?: string;
  content?: string;
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
}

async function readAntigravityLog(sessionId: string, filename: string, home: string = homedir()): Promise<AntigravityTranscriptStep[]> {
  const path = join(home, '.gemini', 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs', filename);
  const text = await readFile(path, 'utf8').catch(() => '');
  return text.split('\n').flatMap((line): AntigravityTranscriptStep[] => {
    try {
      const step = JSON.parse(line) as AntigravityTranscriptStep;
      return typeof step?.step_index === 'number' && typeof step.type === 'string' ? [step] : [];
    } catch {
      return [];
    }
  });
}

/** Steps of an Antigravity conversation in the order agy took them; none when agy has not written the log. */
export async function readAntigravityTranscript(sessionId: string, home: string = homedir()): Promise<AntigravityTranscriptStep[]> {
  return readAntigravityLog(sessionId, 'transcript.jsonl', home);
}

const EMBEDDED_SESSION_INSTRUCTIONS = /\s*<happy-session-instructions>[\s\S]*?<\/happy-session-instructions>\s*/g;

/** Cleans agy's compaction checkpoint text for display by stripping injected Happy session instructions. */
export function formatAntigravityCompactSummary(content: string): string {
  return content.replace(EMBEDDED_SESSION_INSTRUCTIONS, '\n\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Compaction checkpoints added after `afterStep`, and whether a model reply ran after the latest one.
 * When no `PLANNER_RESPONSE` follows the checkpoint (e.g. a manual `/compact`), agy's last
 * `usage_update` reflects the pre-compaction context used to generate the summary.
 */
export function antigravityCheckpointsAfter(
  steps: AntigravityTranscriptStep[],
  afterStep: number,
): { checkpoints: AntigravityTranscriptStep[]; hasPlannerResponseAfterLastCheckpoint: boolean } {
  const checkpoints: AntigravityTranscriptStep[] = [];
  for (const step of steps) {
    if (step.step_index > afterStep && step.type === 'CHECKPOINT') {
      checkpoints.push(step);
    }
  }
  if (checkpoints.length === 0) {
    return { checkpoints, hasPlannerResponseAfterLastCheckpoint: false };
  }
  const lastCheckpointStep = checkpoints[checkpoints.length - 1]!.step_index;
  const hasPlannerResponseAfterLastCheckpoint = steps.some(
    (step) => step.step_index > lastCheckpointStep && step.type === 'PLANNER_RESPONSE',
  );
  return { checkpoints, hasPlannerResponseAfterLastCheckpoint };
}

/**
 * Reads the full (untruncated) compaction summary for `stepIndex` from `transcript_full.jsonl`,
 * falling back to `fallbackContent` from the compact transcript when unavailable.
 */
export async function readAntigravityCompactSummary(
  sessionId: string,
  stepIndex: number,
  fallbackContent?: string,
  home: string = homedir(),
): Promise<string | null> {
  const fullSteps = await readAntigravityLog(sessionId, 'transcript_full.jsonl', home);
  const fullContent = fullSteps.find((step) => step.step_index === stepIndex && step.type === 'CHECKPOINT')?.content;
  const raw = fullContent ?? fallbackContent;
  if (!raw) return null;
  const formatted = formatAntigravityCompactSummary(raw);
  return formatted.length > 0 ? formatted : null;
}

/** agy wraps what the user sent in <USER_REQUEST> and appends context of its own after it. */
const USER_REQUEST = /<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/;

/** Extracts the plain user prompt text from an Antigravity `USER_INPUT` transcript step. */
export function antigravityUserInputText(step: AntigravityTranscriptStep): string | null {
  if (step.type !== 'USER_INPUT') return null;
  const content = step.content?.trim();
  if (!content) return null;
  const sent = userPromptText(stripAcpSessionInstructions(content.match(USER_REQUEST)?.[1] ?? content));
  return sent || null;
}

/** The last `limit` messages of the conversation: what the user sent and the model's replies. */
export function antigravityPreviewMessages(steps: AntigravityTranscriptStep[], limit: number): SessionPreviewMessage[] {
  const messages = steps.flatMap((step): SessionPreviewMessage[] => {
    const content = step.content?.trim();
    if (!content) return [];
    if (step.type === 'PLANNER_RESPONSE') return [{ role: 'assistant', content, timestamp: step.created_at }];
    const sent = antigravityUserInputText(step);
    return sent ? [{ role: 'user', content: sent, timestamp: step.created_at }] : [];
  });
  return messages.slice(-limit);
}

/**
 * Preview messages for an Antigravity conversation: prefers agy's JSONL transcript and falls back
 * to reading SQLite steps when the transcript is missing (e.g. a freshly copied conversation).
 */
export async function getAntigravitySessionPreview(
  sessionId: string,
  limit: number = 10,
  home: string = homedir(),
): Promise<SessionPreviewMessage[]> {
  const fromTranscript = antigravityPreviewMessages(await readAntigravityTranscript(sessionId, home), limit);
  if (fromTranscript.length > 0) return fromTranscript;
  return readAntigravitySessionPreviewFromDb(sessionId, limit, antigravityConversationsDir(home));
}

/**
 * Tokens of the model calls after step `afterStep`, in the breakdown usage reports take. agy's
 * `input_tokens` already leaves out what was read from cache.
 */
export function antigravityUsageAfter(steps: AntigravityTranscriptStep[], afterStep: number): { lastStep: number; tokens: { total: number; input: number; output: number; cache_creation: number; cache_read: number } } {
  const tokens = { total: 0, input: 0, output: 0, cache_creation: 0, cache_read: 0 };
  let lastStep = afterStep;
  for (const step of steps) {
    if (step.step_index <= afterStep) continue;
    lastStep = Math.max(lastStep, step.step_index);
    tokens.input += step.input_tokens ?? 0;
    tokens.output += step.output_tokens ?? 0;
    tokens.cache_read += step.cache_read_tokens ?? 0;
  }
  tokens.total = tokens.input + tokens.output + tokens.cache_read;
  return { lastStep, tokens };
}
