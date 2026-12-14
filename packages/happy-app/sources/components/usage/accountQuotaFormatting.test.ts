import { describe, expect, it } from 'vitest';
import {
    formatProviderDisplayName,
    formatQuotaBalance,
    formatQuotaResetTime,
    getQuotaErrorDisplayMeta,
    getWindowSeverity,
    groupQuotaWindows,
} from './accountQuotaFormatting';

describe('accountQuotaFormatting', () => {
    it('groups windows by group name while preserving order', () => {
        const grouped = groupQuotaWindows([
            { id: 'g1', label: 'Weekly limit', group: 'Gemini Models', usedPercent: 20, remainingPercent: 80 },
            { id: 'g2', label: '5-hour limit', group: 'Gemini Models', usedPercent: 30, remainingPercent: 70 },
            { id: 'c1', label: 'Weekly limit', group: 'Claude and GPT models', usedPercent: 27, remainingPercent: 73 },
        ]);

        expect(grouped).toHaveLength(2);
        expect(grouped[0].group).toBe('Gemini Models');
        expect(grouped[0].windows).toHaveLength(2);
        expect(grouped[1].group).toBe('Claude and GPT models');
        expect(grouped[1].windows).toHaveLength(1);
    });

    it('computes window severity thresholds and status overrides', () => {
        expect(getWindowSeverity(40)).toBe('normal');
        expect(getWindowSeverity(75)).toBe('warning');
        expect(getWindowSeverity(90)).toBe('danger');
        expect(getWindowSeverity(40, 'allowed_warning')).toBe('warning');
        expect(getWindowSeverity(40, 'rejected')).toBe('danger');
    });

    it('formats relative reset countdowns and local absolute time', () => {
        const now = Date.UTC(2026, 11, 14, 4, 0, 0);
        expect(formatQuotaResetTime(null, now)).toBeNull();
        expect(formatQuotaResetTime(now + 45 * 60_000, now)?.relative).toBe('45m');
        expect(formatQuotaResetTime(now + 3 * 3_600_000 + 20 * 60_000, now)?.relative).toBe('3h 20m');
        expect(formatQuotaResetTime(now + (5 * 24 + 18) * 3_600_000, now)?.relative).toBe('5d 18h');
        expect(formatQuotaResetTime(now - 5_000, now)).toMatchObject({ relative: '< 1m', isPast: true });
    });

    it('formats DeepSeek prepaid balances and Codex credits + reset vouchers', () => {
        const deepseek = formatQuotaBalance({
            currency: 'CNY',
            total: 38.5,
            granted: 10,
            toppedUp: 28.5,
            isAvailable: true,
        });
        expect(deepseek.primary).toBe('¥38.50');
        expect(deepseek.details).toEqual([
            { label: 'granted', value: '¥10.00' },
            { label: 'toppedUp', value: '¥28.50' },
        ]);

        const codexUnlimited = formatQuotaBalance({
            currency: 'credits',
            unlimited: true,
            hasCredits: true,
            resetCreditsAvailable: 3,
        });
        expect(codexUnlimited.primary).toBe('Unlimited');
        expect(codexUnlimited.details).toEqual([{ label: 'resetCredits', value: '3' }]);
    });

    it('maps every AccountQuotaErrorKind to distinct UI metadata', () => {
        expect(getQuotaErrorDisplayMeta('apiKeyAuth')).toMatchObject({ tone: 'info', translationKey: 'accountQuota.errorApiKeyAuth' });
        expect(getQuotaErrorDisplayMeta('notLoggedIn')).toMatchObject({ tone: 'warning', translationKey: 'accountQuota.errorNotLoggedIn' });
        expect(getQuotaErrorDisplayMeta('cliTooOld')).toMatchObject({ tone: 'warning', translationKey: 'accountQuota.errorCliTooOld' });
        expect(getQuotaErrorDisplayMeta('rateLimited')).toMatchObject({ tone: 'warning', translationKey: 'accountQuota.errorRateLimited' });
        expect(getQuotaErrorDisplayMeta('unsupported')).toMatchObject({ tone: 'info', translationKey: 'accountQuota.errorUnsupported' });
        expect(getQuotaErrorDisplayMeta('failed')).toMatchObject({ tone: 'error', translationKey: 'accountQuota.errorFailed' });
    });

    it('formats canonical provider display names', () => {
        expect(formatProviderDisplayName('claude')).toBe('Claude');
        expect(formatProviderDisplayName('codex')).toBe('Codex');
        expect(formatProviderDisplayName('antigravity')).toBe('Antigravity');
        expect(formatProviderDisplayName('deepseek')).toBe('DeepSeek');
        expect(formatProviderDisplayName('qoder')).toBe('Qoder');
        expect(formatProviderDisplayName('gemini')).toBe('Gemini');
    });
});
