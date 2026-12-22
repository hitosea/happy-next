import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { listDeepSeekSessions } from './sessionIndex';

function writeZstdFrames(path: string, batches: Record<string, unknown>[][]): void {
  const { zstdCompressSync, constants } = zlib as unknown as {
    zstdCompressSync: (input: string, options: { params: Record<number, number> }) => Buffer;
    constants: Record<string, number>;
  };
  const frames = batches.map((batch) =>
    zstdCompressSync(`${batch.map((e) => JSON.stringify(e)).join('\n')}\n`, {
      params: { [constants.ZSTD_c_checksumFlag]: 1 },
    }),
  );
  writeFileSync(path, Buffer.concat(frames));
}

describe('listDeepSeekSessions', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('lists top-level non-empty DeepSeek sessions from zstd and plain jsonl logs', async () => {
    const dshHome = mkdtempSync(join(tmpdir(), 'dsh-index-'));
    dirs.push(dshHome);

    const makeDir = (ws: string, id: string) => {
      const dir = join(dshHome, 'sessions', ws, id);
      mkdirSync(dir, { recursive: true });
      return dir;
    };

    // 1. Normal zstd session with fallback title (should use cleaned first user prompt)
    writeZstdFrames(join(makeDir('--repo-a--', 'sess-1'), 'session.v4.jsonl.zstd'), [
      [{ type: 'session', version: 4, id: 'sess-1', createdAt: 1_700_000_000_000, cwd: '/tmp/repo-a', delegationDepth: 0 }],
      [
        { type: 'user/message', seq: 0, time: 1_700_000_001_000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix login bug\n\n<happy-session-instructions>internal</happy-session-instructions>' }] } },
        { type: 'session/title', seq: 1, time: 1_700_000_001_500, data: { title: '[Plan Mode Active] Fix', source: { kind: 'fallback' } } },
        { type: 'assistant/message', seq: 2, time: 1_700_000_002_000, data: { message: { content: [{ type: 'text', text: 'Done.' }] } } },
      ],
    ]);

    // 2. Plain jsonl session with non-fallback title (newer)
    const plainLines = [
      { type: 'session', version: 4, id: 'sess-2', createdAt: 1_700_000_100_000, cwd: '/tmp/repo-b', delegationDepth: 0 },
      { type: 'user/message', seq: 0, time: 1_700_000_101_000, data: { source: { kind: 'user' }, content: 'Initial prompt' } },
      { type: 'session/title', seq: 1, time: 1_700_000_102_000, data: { title: 'Custom LLM Title', source: { kind: 'llm' } } },
    ].map((e) => JSON.stringify(e)).join('\n') + '\n';
    writeFileSync(join(makeDir('--repo-b--', 'sess-2'), 'session.v4.jsonl'), plainLines);

    // 3. Empty session (header only, no user/assistant messages) -> skipped
    writeZstdFrames(join(makeDir('--repo-a--', 'sess-empty'), 'session.v4.jsonl.zstd'), [
      [{ type: 'session', version: 4, id: 'sess-empty', createdAt: 1_700_000_200_000, cwd: '/tmp/repo-a', delegationDepth: 0 }],
    ]);

    // 4. Delegated subagent session (delegationDepth > 0) -> skipped
    writeZstdFrames(join(makeDir('--repo-a--', 'sess-sub'), 'session.v4.jsonl.zstd'), [
      [{ type: 'session', version: 4, id: 'sess-sub', createdAt: 1_700_000_300_000, cwd: '/tmp/repo-a', delegationDepth: 1 }],
      [{ type: 'user/message', seq: 0, time: 1_700_000_301_000, data: { source: { kind: 'user' }, content: 'Subtask' } }],
    ]);

    const sessions = await listDeepSeekSessions({ dshHome });
    expect(sessions).toEqual([
      {
        sessionId: 'sess-2',
        originalPath: '/tmp/repo-b',
        title: 'Custom LLM Title',
        updatedAt: 1_700_000_102_000,
        messageCount: 1,
        gitBranch: null,
      },
      {
        sessionId: 'sess-1',
        originalPath: '/tmp/repo-a',
        title: 'Fix login bug',
        updatedAt: 1_700_000_002_000,
        messageCount: 2,
        gitBranch: null,
      },
    ]);
  });

  it('returns an empty list when the sessions directory does not exist', async () => {
    const missing = join(tmpdir(), `dsh-missing-${Date.now()}`);
    expect(await listDeepSeekSessions({ dshHome: missing })).toEqual([]);
  });
});
