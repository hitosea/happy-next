import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  QODER_COMPACT_COMMAND,
  QODER_COMPACT_FAILURE_MESSAGE,
  ensureQoderCompactCommand,
  extractQoderCompactionsAfter,
  formatQoderCompactSummary,
  isQoderCompactNoopText,
  isQoderUpstreamInteractiveUiCompactError,
  parseQoderCompactCommand,
  readLatestQoderCompactBoundaryUuid,
  readQoderCompactionsAfter,
  rewriteQoderCompactErrorText,
  type QoderTranscriptRecord,
} from './compaction';

describe('parseQoderCompactCommand', () => {
  it('parses /compact, /compress, and /summarize with or without instructions', () => {
    expect(parseQoderCompactCommand('/compact')).toEqual({
      isCompact: true,
      command: 'compact',
      originalMessage: '/compact',
    });
    expect(parseQoderCompactCommand('  /compact focus on auth flow  ')).toEqual({
      isCompact: true,
      command: 'compact',
      instructions: 'focus on auth flow',
      originalMessage: '/compact focus on auth flow',
    });
    expect(parseQoderCompactCommand('/compress keep failing tests\nand file paths')).toEqual({
      isCompact: true,
      command: 'compress',
      instructions: 'keep failing tests\nand file paths',
      originalMessage: '/compress keep failing tests\nand file paths',
    });
    expect(parseQoderCompactCommand('/summarize   ')).toEqual({
      isCompact: true,
      command: 'summarize',
      originalMessage: '/summarize',
    });
  });

  it('ignores non-compact commands and plain prompts', () => {
    expect(parseQoderCompactCommand('/compaction').isCompact).toBe(false);
    expect(parseQoderCompactCommand('/compact-now').isCompact).toBe(false);
    expect(parseQoderCompactCommand('/clear').isCompact).toBe(false);
    expect(parseQoderCompactCommand('please /compact this').isCompact).toBe(false);
    expect(parseQoderCompactCommand('hello').isCompact).toBe(false);
  });
});

describe('ensureQoderCompactCommand', () => {
  it('appends compact command with instructions hint when missing and deduplicates by name', () => {
    const result = ensureQoderCompactCommand([
      { name: 'init', description: 'Initialize project' },
      { name: '/init', description: 'Duplicate init' },
      { name: 'review', description: 'Review diff' },
    ]);

    expect(result).toEqual([
      { name: 'init', description: 'Initialize project' },
      { name: 'review', description: 'Review diff' },
      QODER_COMPACT_COMMAND,
    ]);
    expect(QODER_COMPACT_COMMAND.input).toEqual({ hint: '[instructions]' });
  });

  it('keeps an existing compact command without adding a duplicate', () => {
    const existing = {
      name: 'compact',
      description: 'Upstream compact',
      input: { hint: '[custom]' },
    };
    const result = ensureQoderCompactCommand([
      existing,
      { name: '/compact', description: 'Duplicate compact' },
    ]);

    expect(result).toEqual([existing]);
  });
});

describe('compact error rewriting and NOOP detection', () => {
  it('identifies and rewrites upstream misleading interactive UI compact errors', () => {
    const upstream = 'Command /compact requires interactive UI and is not available in ACP.';
    expect(isQoderUpstreamInteractiveUiCompactError(upstream)).toBe(true);
    expect(rewriteQoderCompactErrorText(upstream)).toBe(QODER_COMPACT_FAILURE_MESSAGE);

    const aliasUpstream = 'Command /compress requires interactive UI and is not available in ACP.';
    expect(isQoderUpstreamInteractiveUiCompactError(aliasUpstream)).toBe(true);
    expect(rewriteQoderCompactErrorText(aliasUpstream)).toBe(QODER_COMPACT_FAILURE_MESSAGE);
  });

  it('leaves NOOP notices and normal text untouched', () => {
    const noop = 'Nothing to compress yet.';
    expect(isQoderUpstreamInteractiveUiCompactError(noop)).toBe(false);
    expect(rewriteQoderCompactErrorText(noop)).toBe(noop);
    expect(isQoderCompactNoopText(noop)).toBe(true);
    expect(isQoderCompactNoopText('Conversation is too short to compact.')).toBe(true);
    expect(isQoderCompactNoopText('403 Forbidden: quota exceeded')).toBe(false);
    expect(isQoderCompactNoopText('Command /compact requires interactive UI and is not available in ACP.')).toBe(false);
  });
});

describe('formatQoderCompactSummary', () => {
  it('extracts the main summary body and strips preamble, session instructions, and trailing continuation instructions', () => {
    const raw = [
      'This session is being continued from a previous conversation that ran out of context.',
      'The summary below covers the earlier portion of the conversation.',
      '',
      'Summary:',
      '1. Primary Request and Intent',
      '   - Add native compaction support for Qoder.',
      '',
      '<happy-session-instructions>',
      'Internal instructions',
      '</happy-session-instructions>',
      '',
      '2. Current Work',
      '   - Updated compaction.ts and runQoder.ts.',
      '',
      'If you need specific details from before compaction (like exact code snippets, error messages, or content you generated), read the full transcript at: /home/coder/.qoder/projects/-repo/s1.jsonl',
      '',
      'Continue the conversation from where it left off without asking the user any further questions.',
      'Resume directly — do not acknowledge the summary, do not recap what was happening, do not preface with "I\'ll continue" or similar.',
      'Pick up the last task as if the break never happened.',
      'The messages after this summary are the most recent messages from before compaction, kept verbatim. The summary was written without seeing them, so something it says has not happened yet may already have happened in them.',
    ].join('\n');

    expect(formatQoderCompactSummary(raw)).toBe([
      '1. Primary Request and Intent',
      '   - Add native compaction support for Qoder.',
      '',
      '2. Current Work',
      '   - Updated compaction.ts and runQoder.ts.',
    ].join('\n'));
  });

  it('handles summaries with only trailing continuation text or plain content', () => {
    expect(formatQoderCompactSummary('Kept key architectural decisions.\n\nContinue the conversation from where it left off without asking the user any further questions.')).toBe(
      'Kept key architectural decisions.',
    );
    expect(formatQoderCompactSummary('   ')).toBeNull();
  });
});

describe('extractQoderCompactionsAfter', () => {
  const boundary = (uuid: string, trigger: string = 'manual', extra: Partial<QoderTranscriptRecord> = {}): QoderTranscriptRecord => ({
    type: 'system',
    subtype: 'compact_boundary',
    uuid,
    isSidechain: false,
    isCompactSummary: true,
    compactMetadata: { trigger },
    ...extra,
  });

  const summaryUser = (parentUuid: string, text: string): QoderTranscriptRecord => ({
    type: 'user',
    uuid: `summary-${parentUuid}`,
    parentUuid,
    isSidechain: false,
    isCompactSummary: true,
    message: { role: 'user', content: [{ type: 'text', text }] },
  });

  it('extracts a standalone manual compaction with no subsequent assistant response', () => {
    const records: QoderTranscriptRecord[] = [
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'hi' } },
      { type: 'assistant', uuid: 'a1', isSidechain: false },
      boundary('b1', 'manual'),
      summaryUser('b1', 'This session is being continued from a previous conversation that ran out of context.\nThe summary below covers the earlier portion of the conversation.\n\nSummary:\nKept task state.\n\nContinue the conversation from where it left off without asking the user any further questions.'),
      { type: 'assistant', uuid: 'side-a', isSidechain: true },
    ];

    expect(extractQoderCompactionsAfter(records, null)).toEqual({
      compactions: [{ boundaryUuid: 'b1', trigger: 'manual', summary: 'Kept task state.' }],
      lastBoundaryUuid: 'b1',
      hasAssistantResponseAfterLastBoundary: false,
    });
  });

  it('detects auto-compaction followed by a main-chain assistant reply and skips already-reported boundaries', () => {
    const records: QoderTranscriptRecord[] = [
      boundary('b1', 'manual'),
      summaryUser('b1', 'Older summary'),
      { type: 'assistant', uuid: 'a1', isSidechain: false },
      boundary('b2', 'auto'),
      { type: 'active-leaf' },
      summaryUser('b2', 'Fresh auto summary'),
      { type: 'assistant', uuid: 'a2', isSidechain: false },
    ];

    expect(extractQoderCompactionsAfter(records, 'b1')).toEqual({
      compactions: [{ boundaryUuid: 'b2', trigger: 'auto', summary: 'Fresh auto summary' }],
      lastBoundaryUuid: 'b2',
      hasAssistantResponseAfterLastBoundary: true,
    });

    expect(extractQoderCompactionsAfter(records, 'b2')).toEqual({
      compactions: [],
      lastBoundaryUuid: 'b2',
      hasAssistantResponseAfterLastBoundary: false,
    });
  });

  it('supports multiple compactions after afterBoundaryUuid and string summary content', () => {
    const records: QoderTranscriptRecord[] = [
      boundary('b1', 'auto'),
      { type: 'user', uuid: 's1', parentUuid: 'b1', isCompactSummary: true, message: { role: 'user', content: 'First summary' } },
      boundary('b2', 'manual'),
      { type: 'user', uuid: 's2', parentUuid: 'b2', isCompactSummary: true, message: { role: 'user', content: 'Second summary' } },
    ];

    expect(extractQoderCompactionsAfter(records, null)).toEqual({
      compactions: [
        { boundaryUuid: 'b1', trigger: 'auto', summary: 'First summary' },
        { boundaryUuid: 'b2', trigger: 'manual', summary: 'Second summary' },
      ],
      lastBoundaryUuid: 'b2',
      hasAssistantResponseAfterLastBoundary: false,
    });
  });
});

describe('readQoderCompactionsAfter and readLatestQoderCompactBoundaryUuid', () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'qoder-compaction-'));
    vi.stubEnv('QODER_CONFIG_DIR', join(tempRoot, 'qoder'));
    vi.stubEnv('QODERCN_CONFIG_DIR', join(tempRoot, 'qoder-cn'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  const writeTranscript = (build: 'intl' | 'cn', sessionId: string, lines: Array<unknown | string>) => {
    const base = join(tempRoot, build === 'cn' ? 'qoder-cn' : 'qoder', 'projects', '-repo-work');
    mkdirSync(base, { recursive: true });
    writeFileSync(
      join(base, `${sessionId}.jsonl`),
      lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n') + '\n',
    );
  };

  it('reads boundaries and summaries from both Qoder and Qoder CN config directories', async () => {
    const transcript = [
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'hello' } },
      '{corrupted-json',
      { type: 'system', subtype: 'compact_boundary', uuid: 'b-intl-1', isSidechain: false, compactMetadata: { trigger: 'manual' } },
      {
        type: 'user',
        uuid: 's-intl-1',
        parentUuid: 'b-intl-1',
        isSidechain: false,
        isCompactSummary: true,
        message: { role: 'user', content: [{ type: 'text', text: 'Summary body for intl\n\nContinue the conversation from where it left off without asking the user any further questions.' }] },
      },
    ];
    writeTranscript('intl', 'sess-intl', transcript);

    writeTranscript('cn', 'sess-cn', [
      { type: 'system', subtype: 'compact_boundary', uuid: 'b-cn-1', isSidechain: false, compactMetadata: { trigger: 'auto' } },
      {
        type: 'user',
        uuid: 's-cn-1',
        parentUuid: 'b-cn-1',
        isSidechain: false,
        isCompactSummary: true,
        message: { role: 'user', content: [{ type: 'text', text: 'Summary body for cn' }] },
      },
      { type: 'assistant', uuid: 'a-cn-1', isSidechain: false },
    ]);

    expect(await readLatestQoderCompactBoundaryUuid('sess-intl', 'intl')).toBe('b-intl-1');
    expect(await readQoderCompactionsAfter('sess-intl', null, 'intl')).toEqual({
      compactions: [{ boundaryUuid: 'b-intl-1', trigger: 'manual', summary: 'Summary body for intl' }],
      lastBoundaryUuid: 'b-intl-1',
      hasAssistantResponseAfterLastBoundary: false,
    });

    expect(await readLatestQoderCompactBoundaryUuid('sess-cn', 'cn')).toBe('b-cn-1');
    expect(await readQoderCompactionsAfter('sess-cn', null, 'cn')).toEqual({
      compactions: [{ boundaryUuid: 'b-cn-1', trigger: 'auto', summary: 'Summary body for cn' }],
      lastBoundaryUuid: 'b-cn-1',
      hasAssistantResponseAfterLastBoundary: true,
    });

    expect(await readLatestQoderCompactBoundaryUuid('missing', 'intl')).toBeNull();
    expect(await readQoderCompactionsAfter('missing', null, 'intl')).toEqual({
      compactions: [],
      lastBoundaryUuid: null,
      hasAssistantResponseAfterLastBoundary: false,
    });
  });
});
