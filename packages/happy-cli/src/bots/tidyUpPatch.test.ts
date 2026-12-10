import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getRandomBytes } from '@/api/encryption';
import { BotWorkspaceSync, type BotKvItem, type BotWorkspaceKvTransport } from './botWorkspaceSync';
import { applyTidyUpMemoryPatch, parseTidyUpMemoryPatch } from './tidyUpPatch';

function createMemoryKv(): BotWorkspaceKvTransport {
    const store = new Map<string, { value: string; version: number }>();
    return {
        async get(key: string): Promise<BotKvItem | null> {
            const entry = store.get(key);
            return entry ? { key, value: entry.value, version: entry.version } : null;
        },
        async mutate(mutations) {
            const results: Array<{ key: string; version: number }> = [];
            for (const m of mutations) {
                const existing = store.get(m.key);
                const nextVersion = existing ? existing.version + 1 : 1;
                if (m.value === null) store.delete(m.key);
                else store.set(m.key, { value: m.value, version: nextVersion });
                results.push({ key: m.key, version: nextVersion });
            }
            return { success: true, results };
        },
    };
}

describe('tidyUpPatch (zero-tool nightly memory organizer)', () => {
    let tempDir: string;
    let workspaceSync: BotWorkspaceSync;

    beforeEach(async () => {
        tempDir = mkdtempSync(join(tmpdir(), 'happy-tidy-test-'));
        const domainKey = getRandomBytes(32);
        workspaceSync = new BotWorkspaceSync({
            botId: 'bot-1',
            botSlug: 'scout',
            loadBotDomainKey: async () => domainKey,
            kvTransport: createMemoryKv(),
            baseDir: tempDir,
        });
        await workspaceSync.append({ content: '- Old temporary workaround for v1\n- Always run yarn typecheck' });
    });

    afterEach(() => {
        rmSync(tempDir, { recursive: true, force: true });
    });

    it('treats NO_REPLY as a clean no-op without mutating memory', async () => {
        const res = await applyTidyUpMemoryPatch(workspaceSync, 'NO_REPLY');
        expect(res).toEqual({
            ok: true,
            changed: false,
            summary: 'No memory changes needed (NO_REPLY)',
            addedLines: [],
            removedLines: [],
        });
    });

    it('applies add/remove patch atomically, blocks re-adding removed lines, and supports 1-click Undo', async () => {
        const output = `
I reviewed MEMORY.md and consolidated duplicate notes.
<memory_patch>
{
  "summary": "Archived obsolete v1 workaround and added monorepo build note",
  "remove": ["Old temporary workaround for v1"],
  "add": ["- Rebuild happy-wire after schema updates"]
}
</memory_patch>`;

        const res = await applyTidyUpMemoryPatch(workspaceSync, output);
        expect(res.ok).toBe(true);
        if (!res.ok) throw new Error(res.error);
        expect(res.changed).toBe(true);
        expect(res.removedLines).toEqual(['- Old temporary workaround for v1']);
        expect(res.addedLines).toEqual(['- Rebuild happy-wire after schema updates']);

        const after = await workspaceSync.read('memory');
        expect(after.content).not.toContain('Old temporary workaround for v1');
        expect(after.content).toContain('Always run yarn typecheck');
        expect(after.content).toContain('Rebuild happy-wire after schema updates');

        // Readd guard blocks stale session from re-adding the line Tidy-up just removed
        const staleReadd = await workspaceSync.append({ content: '- Old temporary workaround for v1' });
        expect(staleReadd.ok).toBe(false);
        if (!staleReadd.ok) expect(staleReadd.code).toBe('READD_GUARD_BLOCKED');

        // 1-click Undo restores pre-tidy snapshot cleanly
        const undone = await workspaceSync.undoMemory();
        expect(undone.ok).toBe(true);
        if (undone.ok) {
            expect(undone.content).toContain('Old temporary workaround for v1');
        }
    });

    it('rejects tidy-up patches containing suspected secrets', async () => {
        const output = `<memory_patch>{"add": ["token: ghp_1234567890abcdefghijklmnop1234567890"]}</memory_patch>`;
        const res = await applyTidyUpMemoryPatch(workspaceSync, output);
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.code).toBe('SUSPECTED_SECRET_BLOCKED');
    });

    it('returns INVALID_PATCH on unparseable output', () => {
        const parsed = parseTidyUpMemoryPatch('just some prose without json');
        expect(parsed.kind).toBe('invalid');
    });
});
