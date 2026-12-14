import { describe, expect, it } from 'vitest';
import {
    isCompactSlashCommandInput,
    isCompactUnsupportedForFlavor,
    shouldBlockCompactInput,
} from './compactCommandGate';

describe('compactCommandGate', () => {
    it('detects /compact and /compact with arguments', () => {
        expect(isCompactSlashCommandInput('/compact')).toBe(true);
        expect(isCompactSlashCommandInput('  /compact  ')).toBe(true);
        expect(isCompactSlashCommandInput('/COMPACT')).toBe(true);
        expect(isCompactSlashCommandInput('/compact focus on auth')).toBe(true);
        expect(isCompactSlashCommandInput('/compact\nkeep errors')).toBe(true);
    });

    it('does not falsely match non-/compact inputs', () => {
        expect(isCompactSlashCommandInput('/compaction')).toBe(false);
        expect(isCompactSlashCommandInput('/compact-all')).toBe(false);
        expect(isCompactSlashCommandInput('please /compact this')).toBe(false);
        expect(isCompactSlashCommandInput('/clear')).toBe(false);
        expect(isCompactSlashCommandInput('')).toBe(false);
    });

    it('marks gemini as unsupported and other agents as supported', () => {
        expect(isCompactUnsupportedForFlavor('gemini')).toBe(true);
        expect(isCompactUnsupportedForFlavor('GEMINI')).toBe(true);
        expect(isCompactUnsupportedForFlavor('claude')).toBe(false);
        expect(isCompactUnsupportedForFlavor('codex')).toBe(false);
        expect(isCompactUnsupportedForFlavor('antigravity')).toBe(false);
        expect(isCompactUnsupportedForFlavor('deepseek')).toBe(false);
        expect(isCompactUnsupportedForFlavor('qoder')).toBe(false);
        expect(isCompactUnsupportedForFlavor('qodercn')).toBe(false);
        expect(isCompactUnsupportedForFlavor(null)).toBe(false);
        expect(isCompactUnsupportedForFlavor(undefined)).toBe(false);
    });

    it('blocks /compact only for unsupported flavors', () => {
        expect(shouldBlockCompactInput('/compact', 'gemini')).toBe(true);
        expect(shouldBlockCompactInput('/compact summarize', 'gemini')).toBe(true);
        expect(shouldBlockCompactInput('/clear', 'gemini')).toBe(false);
        expect(shouldBlockCompactInput('hello gemini', 'gemini')).toBe(false);
        expect(shouldBlockCompactInput('/compact', 'claude')).toBe(false);
        expect(shouldBlockCompactInput('/compact', 'codex')).toBe(false);
        expect(shouldBlockCompactInput('/compact', 'qoder')).toBe(false);
        expect(shouldBlockCompactInput('/compact', 'qodercn')).toBe(false);
        expect(shouldBlockCompactInput('/compact', 'antigravity')).toBe(false);
        expect(shouldBlockCompactInput('/compact', 'deepseek')).toBe(false);
    });
});
