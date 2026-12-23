#!/usr/bin/env tsx

import * as fs from 'fs';
import * as path from 'path';

interface ChangelogEntry {
    version: number;
    date: string;
    summary: string;
    changes: string[];
    rawMarkdown?: string;
}

interface ChangelogData {
    entries: ChangelogEntry[];
    latestVersion: number;
}

function parseChangelogFile(changelogPath: string): ChangelogData {
    if (!fs.existsSync(changelogPath)) {
        console.warn(`${path.basename(changelogPath)} not found, creating empty changelog data`);
        return { entries: [], latestVersion: 0 };
    }

    const content = fs.readFileSync(changelogPath, 'utf-8');
    const entries: ChangelogEntry[] = [];
    
    // Split by version headers (## Version X - Date)
    const versionSections = content.split(/^## Version (\d+) - (.+)$/gm);
    
    // Skip the first element (content before first version)
    for (let i = 1; i < versionSections.length; i += 3) {
        const versionStr = versionSections[i];
        const dateStr = versionSections[i + 1];
        const changesContent = versionSections[i + 2];
        
        const version = parseInt(versionStr, 10);
        if (isNaN(version)) continue;
        
        // Extract summary and bullet points
        const changes: string[] = [];
        const lines = changesContent.trim().split('\n');
        let summary = '';
        let foundFirstBullet = false;
        
        for (const line of lines) {
            const trimmed = line.trim();
            if (trimmed.startsWith('- ')) {
                foundFirstBullet = true;
                changes.push(trimmed.substring(2));
            } else if (!foundFirstBullet && trimmed.length > 0) {
                // This is part of the summary (before any bullet points)
                summary += (summary ? ' ' : '') + trimmed;
            }
        }
        
        entries.push({
            version,
            date: dateStr.trim(),
            summary: summary.trim(),
            changes,
            rawMarkdown: `## Version ${version} - ${dateStr}\n${changesContent}`.trim()
        });
    }
    
    // Sort entries by version descending (newest first)
    entries.sort((a, b) => b.version - a.version);
    
    const latestVersion = entries.length > 0 ? entries[0].version : 0;
    
    return { entries, latestVersion };
}

function parseChangelog(changelogPath: string = path.join(__dirname, '../../CHANGELOG.md')): ChangelogData {
    return parseChangelogFile(changelogPath);
}

function writeChangelogJson(changelogPath: string, outputPath: string): ChangelogData {
    console.log(`Parsing ${path.basename(changelogPath)}...`);

    const changelogData = parseChangelogFile(changelogPath);

    // Ensure directory exists
    const dir = path.dirname(outputPath);
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }

    // Write the parsed data
    fs.writeFileSync(outputPath, JSON.stringify(changelogData, null, 2));

    console.log(`✅ Parsed ${changelogData.entries.length} changelog entries`);
    console.log(`📝 Latest version: ${changelogData.latestVersion}`);
    console.log(`💾 Output written to: ${outputPath}`);

    return changelogData;
}

function main() {
    const enData = writeChangelogJson(
        path.join(__dirname, '../../CHANGELOG.md'),
        path.join(__dirname, '../changelog/changelog.json'),
    );

    const zhPath = path.join(__dirname, '../../CHANGELOG.zh-CN.md');
    if (fs.existsSync(zhPath)) {
        const zhData = writeChangelogJson(
            zhPath,
            path.join(__dirname, '../changelog/changelog.zh-CN.json'),
        );

        const zhVersions = new Set(zhData.entries.map(e => e.version));
        const missingVersions = enData.entries
            .map(e => e.version)
            .filter(v => !zhVersions.has(v));
        if (missingVersions.length > 0) {
            console.warn(`⚠️ CHANGELOG.zh-CN.md is missing versions: ${missingVersions.join(', ')} (will fall back to English)`);
        }
    }
}

if (require.main === module) {
    main();
}

export { parseChangelog, parseChangelogFile };