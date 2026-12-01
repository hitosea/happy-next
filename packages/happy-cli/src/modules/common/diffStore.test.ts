import { afterAll, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { configuration } from '@/configuration';
import { getDiffDetail, saveDiffRecords, type DiffRecord } from './diffStore';

const { happyHomeDir } = configuration;

vi.mock('@/configuration', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    return { configuration: { happyHomeDir: mkdtempSync(join(tmpdir(), 'happy-cli-diff-store-')) } };
});

vi.mock('@/ui/logger', () => ({
    logger: {
        debug: vi.fn(),
        warn: vi.fn(),
    },
}));

const record = (sessionId: string, overrides: Partial<DiffRecord> = {}): { sessionId: string; record: DiffRecord } => ({
    sessionId,
    record: {
        callId: 'call-1',
        agent: 'claude',
        filePath: '/src/a.ts',
        diff: JSON.stringify({ oldString: 'a', newString: 'b' }),
        additions: 1,
        deletions: 1,
        timestamp: 1000,
        ...overrides,
    },
});

const sessionFile = (sessionId: string) => join(happyHomeDir, 'diffs', `${sessionId}.json`);

describe('diffStore', () => {
    afterAll(() => {
        rmSync(happyHomeDir, { recursive: true, force: true });
    });

    it('deduplicates records with the same callId and filePath', () => {
        const { sessionId, record: first } = record('session-dedupe');
        const updated: DiffRecord = { ...first, diff: JSON.stringify({ oldString: 'a', newString: 'c' }), timestamp: 2000 };
        const otherFile: DiffRecord = { ...first, filePath: '/src/b.ts', timestamp: 3000 };

        saveDiffRecords(sessionId, [first]);
        saveDiffRecords(sessionId, [updated, otherFile]);

        const stored: DiffRecord[] = JSON.parse(readFileSync(sessionFile(sessionId), 'utf-8'));
        expect(stored).toHaveLength(2);
        expect(getDiffDetail(sessionId, 'call-1', '/src/a.ts')).toEqual({
            diff: JSON.stringify({ oldString: 'a', newString: 'c' }),
            additions: 1,
            deletions: 1,
        });
        expect(getDiffDetail(sessionId, 'call-1', '/src/b.ts')).not.toBeNull();
    });

    it('skips rewriting the file when the same diff is saved again', () => {
        const { sessionId, record: first } = record('session-skip');
        saveDiffRecords(sessionId, [first]);
        rmSync(sessionFile(sessionId));

        // Same edit trimmed again (e.g. its permission request): nothing changed, so the file is not touched
        saveDiffRecords(sessionId, [{ ...first, timestamp: 2000 }]);
        expect(existsSync(sessionFile(sessionId))).toBe(false);

        // A changed diff for the same call is still written
        saveDiffRecords(sessionId, [{ ...first, diff: JSON.stringify({ oldString: 'a', newString: 'z' }) }]);
        expect(getDiffDetail(sessionId, 'call-1', '/src/a.ts')?.diff).toBe(JSON.stringify({ oldString: 'a', newString: 'z' }));
    });
});
