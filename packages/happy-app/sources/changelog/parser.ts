import { getCurrentLanguage, type SupportedLanguage } from '@/text';
import { ChangelogData, ChangelogEntry } from './types';
import defaultChangelogJson from './changelog.json';
import zhChangelogJson from './changelog.zh-CN.json';

const defaultChangelogData = defaultChangelogJson as ChangelogData;
const zhChangelogData = zhChangelogJson as ChangelogData;
const resolvedCache = new Map<SupportedLanguage, ChangelogData>();

function isChineseLanguage(language: SupportedLanguage): boolean {
    return language === 'zh-Hans' || language === 'zh-Hant';
}

/**
 * Resolve changelog data for the given language, falling back to English per entry
 * if a version has not been translated yet.
 */
export function resolveChangelogData(
    language: SupportedLanguage,
    baseData: ChangelogData,
    localizedZhData?: ChangelogData | null,
): ChangelogData {
    if (!isChineseLanguage(language) || !localizedZhData || localizedZhData.entries.length === 0) {
        return baseData;
    }

    const zhByVersion = new Map<number, ChangelogEntry>();
    for (const entry of localizedZhData.entries) {
        zhByVersion.set(entry.version, entry);
    }

    const mergedEntries: ChangelogEntry[] = baseData.entries.map(
        entry => zhByVersion.get(entry.version) ?? entry
    );

    const baseVersions = new Set(baseData.entries.map(e => e.version));
    for (const entry of localizedZhData.entries) {
        if (!baseVersions.has(entry.version)) {
            mergedEntries.push(entry);
        }
    }

    mergedEntries.sort((a, b) => b.version - a.version);

    const latestVersion = mergedEntries.length > 0 ? mergedEntries[0].version : 0;
    return { entries: mergedEntries, latestVersion };
}

export function getChangelogData(language: SupportedLanguage = getCurrentLanguage()): ChangelogData {
    const cached = resolvedCache.get(language);
    if (cached) {
        return cached;
    }

    const resolved = isChineseLanguage(language)
        ? resolveChangelogData(language, defaultChangelogData, zhChangelogData)
        : defaultChangelogData;

    resolvedCache.set(language, resolved);
    return resolved;
}

export function getChangelogEntries(): ChangelogEntry[] {
    return getChangelogData().entries;
}

export function getLatestVersion(): number {
    return defaultChangelogData.latestVersion;
}

export function getUnreadEntries(lastViewedVersion: number): ChangelogEntry[] {
    return getChangelogData().entries.filter(entry => entry.version > lastViewedVersion);
}