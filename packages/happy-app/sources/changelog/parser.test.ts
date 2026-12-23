import { describe, expect, it, vi } from 'vitest';

const mockGetCurrentLanguage = vi.hoisted(() => vi.fn(() => 'en' as const));

vi.mock('@/text', () => ({
    getCurrentLanguage: mockGetCurrentLanguage,
}));

import { getChangelogData, getLatestVersion, resolveChangelogData } from './parser';
import type { ChangelogData } from './types';
import enData from './changelog.json';
import zhData from './changelog.zh-CN.json';

describe('resolveChangelogData', () => {
    const sampleEn: ChangelogData = {
        latestVersion: 2,
        entries: [
            { version: 2, date: '2026-12-20', summary: 'EN v2', changes: ['EN item 2'] },
            { version: 1, date: '2026-12-19', summary: 'EN v1', changes: ['EN item 1'] },
        ],
    };

    const sampleZhPartial: ChangelogData = {
        latestVersion: 2,
        entries: [
            { version: 2, date: '2026-12-20', summary: '中文 v2', changes: ['中文条目 2'] },
        ],
    };

    it('returns English entries for non-Chinese languages', () => {
        expect(resolveChangelogData('en', sampleEn, sampleZhPartial)).toEqual(sampleEn);
        expect(resolveChangelogData('ja', sampleEn, sampleZhPartial)).toEqual(sampleEn);
    });

    it('returns Chinese entries for zh-Hans and zh-Hant with English fallback for missing versions', () => {
        for (const lang of ['zh-Hans', 'zh-Hant'] as const) {
            const resolved = resolveChangelogData(lang, sampleEn, sampleZhPartial);
            expect(resolved.latestVersion).toBe(2);
            expect(resolved.entries).toHaveLength(2);
            expect(resolved.entries[0].summary).toBe('中文 v2');
            expect(resolved.entries[1].summary).toBe('EN v1');
        }
    });

    it('falls back to English when Chinese data is missing or empty', () => {
        expect(resolveChangelogData('zh-Hans', sampleEn, null)).toEqual(sampleEn);
        expect(resolveChangelogData('zh-Hans', sampleEn, { entries: [], latestVersion: 0 })).toEqual(sampleEn);
    });
});

describe('generated changelog.json and changelog.zh-CN.json', () => {
    it('have matching versions and dates for all entries', () => {
        const en = enData as ChangelogData;
        const zh = zhData as ChangelogData;

        expect(zh.latestVersion).toBe(en.latestVersion);
        expect(zh.entries.map(e => e.version)).toEqual(en.entries.map(e => e.version));
        expect(zh.entries.map(e => e.date)).toEqual(en.entries.map(e => e.date));

        for (const entry of zh.entries) {
            expect(entry.summary.length).toBeGreaterThan(0);
            expect(entry.changes.length).toBeGreaterThan(0);
        }
    });

    it('loads localized data via getChangelogData based on language', () => {
        const enResolved = getChangelogData('en');
        const zhHansResolved = getChangelogData('zh-Hans');
        const zhHantResolved = getChangelogData('zh-Hant');

        expect(getLatestVersion()).toBe((enData as ChangelogData).latestVersion);
        expect(enResolved.entries[0].summary).toBe((enData as ChangelogData).entries[0].summary);
        expect(zhHansResolved.entries[0].summary).toBe((zhData as ChangelogData).entries[0].summary);
        expect(zhHantResolved.entries[0].summary).toBe((zhData as ChangelogData).entries[0].summary);
        expect(zhHansResolved.entries[0].summary).not.toBe(enResolved.entries[0].summary);
    });
});
