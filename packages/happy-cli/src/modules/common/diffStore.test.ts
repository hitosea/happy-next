import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { configuration } from '@/configuration';
import { getDiffDetail, saveDiffRecords, type DiffRecord } from './diffStore';

vi.mock('@/configuration', () => ({
    configuration: {
        happyHomeDir: '/tmp/happy-cli-test-diff-home',
    },
}));

vi.mock('@/ui/logger', () => ({
    logger: {
        debug: vi.fn(),
        warn: vi.fn(),
    },
}));

const diffsDir = join(configuration.happyHomeDir, 'diffs');
const testSessionId = 'test-session-diff-store';

describe('diffStore', () => {
    const filePath = join(diffsDir, `${testSessionId}.json`);

    beforeEach(() => {
        if (existsSync(filePath)) rmSync(filePath);
    });

    afterEach(() => {
        if (existsSync(filePath)) rmSync(filePath);
    });

    it('deduplicates records with the same callId and filePath', () => {
        const first: DiffRecord = {
            callId: 'call-1',
            agent: 'claude',
            filePath: '/src/a.ts',
            diff: JSON.stringify({ oldString: 'a', newString: 'b' }),
            additions: 1,
            deletions: 1,
            timestamp: 1000,
        };
        const updated: DiffRecord = {
            ...first,
            diff: JSON.stringify({ oldString: 'a', newString: 'c' }),
            timestamp: 2000,
        };
        const otherFile: DiffRecord = {
            ...first,
            filePath: '/src/b.ts',
            timestamp: 3000,
        };

        saveDiffRecords(testSessionId, [first]);
        saveDiffRecords(testSessionId, [updated, otherFile]);

        const stored: DiffRecord[] = JSON.parse(readFileSync(filePath, 'utf-8'));
        expect(stored).toHaveLength(2);
        expect(getDiffDetail(testSessionId, 'call-1', '/src/a.ts')).toEqual({
            diff: JSON.stringify({ oldString: 'a', newString: 'c' }),
            additions: 1,
            deletions: 1,
        });
        expect(getDiffDetail(testSessionId, 'call-1', '/src/b.ts')).not.toBeNull();
    });
});
