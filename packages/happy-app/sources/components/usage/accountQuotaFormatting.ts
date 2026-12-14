import type {
    AccountQuotaBalance,
    AccountQuotaErrorKind,
    AccountQuotaWindow,
    AccountQuotaWindowStatus,
    UsageProvider,
} from 'happy-wire';

export interface GroupedQuotaWindows {
    group: string | null;
    windows: AccountQuotaWindow[];
}

export interface FormattedResetTime {
    relative: string;
    absolute: string;
    isPast: boolean;
}

export type QuotaWindowSeverity = 'normal' | 'warning' | 'danger';

export interface FormattedBalance {
    primary: string;
    details: Array<{ label: 'granted' | 'toppedUp' | 'resetCredits' | 'status'; value: string }>;
}

/**
 * Groups quota windows by `window.group` while preserving original ordering.
 */
export function groupQuotaWindows(windows: readonly AccountQuotaWindow[]): GroupedQuotaWindows[] {
    const groups = new Map<string | null, AccountQuotaWindow[]>();
    for (const win of windows) {
        const key = win.group?.trim() ? win.group.trim() : null;
        const list = groups.get(key);
        if (list) {
            list.push(win);
        } else {
            groups.set(key, [win]);
        }
    }
    return Array.from(groups.entries()).map(([group, list]) => ({ group, windows: list }));
}

/**
 * Computes visual severity for a quota window progress bar.
 */
export function getWindowSeverity(
    usedPercent: number,
    status?: AccountQuotaWindowStatus,
): QuotaWindowSeverity {
    if (status === 'rejected' || usedPercent >= 90) return 'danger';
    if (status === 'allowed_warning' || usedPercent >= 75) return 'warning';
    return 'normal';
}

/**
 * Formats a reset timestamp (epoch ms) into both a relative countdown and local absolute time.
 */
export function formatQuotaResetTime(
    resetsAtMs: number | null | undefined,
    nowMs: number = Date.now(),
): FormattedResetTime | null {
    if (typeof resetsAtMs !== 'number' || !Number.isFinite(resetsAtMs) || resetsAtMs <= 0) {
        return null;
    }

    const diffMs = resetsAtMs - nowMs;
    const isPast = diffMs <= 0;
    let relative: string;

    if (isPast) {
        relative = '< 1m';
    } else {
        const totalMins = Math.ceil(diffMs / 60_000);
        if (totalMins < 60) {
            relative = `${totalMins}m`;
        } else if (totalMins < 24 * 60) {
            const hours = Math.floor(totalMins / 60);
            const mins = totalMins % 60;
            relative = mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
        } else {
            const days = Math.floor(totalMins / (24 * 60));
            const hours = Math.floor((totalMins % (24 * 60)) / 60);
            relative = hours > 0 ? `${days}d ${hours}h` : `${days}d`;
        }
    }

    const date = new Date(resetsAtMs);
    const pad = (n: number) => String(n).padStart(2, '0');
    const absolute = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;

    return { relative, absolute, isPast };
}

function formatCurrencyValue(currency: string, amount: number): string {
    const code = currency.trim().toUpperCase();
    const formatted = amount.toFixed(2);
    if (code === 'USD') return `$${formatted}`;
    if (code === 'CNY') return `¥${formatted}`;
    if (code === 'CREDITS') return `${formatted} credits`;
    return `${formatted} ${code}`;
}

/**
 * Formats a provider balance / credit / reset voucher block for UI display.
 */
export function formatQuotaBalance(balance: AccountQuotaBalance): FormattedBalance {
    let primary: string;
    if (balance.unlimited) {
        primary = 'Unlimited';
    } else if (typeof balance.total === 'number' && Number.isFinite(balance.total)) {
        primary = formatCurrencyValue(balance.currency, balance.total);
    } else if (balance.totalText && balance.totalText.trim()) {
        primary = balance.currency.toLowerCase() === 'credits'
            ? `${balance.totalText.trim()} credits`
            : `${balance.totalText.trim()} ${balance.currency}`;
    } else if (balance.hasCredits === false) {
        primary = '0';
    } else {
        primary = '—';
    }

    const details: FormattedBalance['details'] = [];
    if (typeof balance.granted === 'number' && Number.isFinite(balance.granted)) {
        details.push({ label: 'granted', value: formatCurrencyValue(balance.currency, balance.granted) });
    }
    if (typeof balance.toppedUp === 'number' && Number.isFinite(balance.toppedUp)) {
        details.push({ label: 'toppedUp', value: formatCurrencyValue(balance.currency, balance.toppedUp) });
    }
    if (typeof balance.resetCreditsAvailable === 'number' && balance.resetCreditsAvailable >= 0) {
        details.push({ label: 'resetCredits', value: String(balance.resetCreditsAvailable) });
    }

    return { primary, details };
}

export function formatProviderDisplayName(provider: UsageProvider): string {
    switch (provider) {
        case 'claude':
            return 'Claude';
        case 'codex':
            return 'Codex';
        case 'antigravity':
            return 'Antigravity';
        case 'deepseek':
            return 'DeepSeek';
        case 'qoder':
            return 'Qoder';
        case 'gemini':
            return 'Gemini';
    }
}

export interface QuotaErrorDisplayMeta {
    icon: 'key-outline' | 'log-in-outline' | 'arrow-up-circle-outline' | 'speedometer-outline' | 'ban-outline' | 'alert-circle-outline';
    tone: 'info' | 'warning' | 'error';
    translationKey:
        | 'accountQuota.errorApiKeyAuth'
        | 'accountQuota.errorNotLoggedIn'
        | 'accountQuota.errorCliTooOld'
        | 'accountQuota.errorRateLimited'
        | 'accountQuota.errorUnsupported'
        | 'accountQuota.errorFailed';
}

export function getQuotaErrorDisplayMeta(errorKind: AccountQuotaErrorKind): QuotaErrorDisplayMeta {
    switch (errorKind) {
        case 'apiKeyAuth':
            return { icon: 'key-outline', tone: 'info', translationKey: 'accountQuota.errorApiKeyAuth' };
        case 'notLoggedIn':
            return { icon: 'log-in-outline', tone: 'warning', translationKey: 'accountQuota.errorNotLoggedIn' };
        case 'cliTooOld':
            return { icon: 'arrow-up-circle-outline', tone: 'warning', translationKey: 'accountQuota.errorCliTooOld' };
        case 'rateLimited':
            return { icon: 'speedometer-outline', tone: 'warning', translationKey: 'accountQuota.errorRateLimited' };
        case 'unsupported':
            return { icon: 'ban-outline', tone: 'info', translationKey: 'accountQuota.errorUnsupported' };
        case 'failed':
            return { icon: 'alert-circle-outline', tone: 'error', translationKey: 'accountQuota.errorFailed' };
    }
}
