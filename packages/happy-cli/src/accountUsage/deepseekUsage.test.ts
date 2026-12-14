import { describe, expect, it, vi } from 'vitest';
import {
    DEEPSEEK_BALANCE_URL,
    fetchDeepSeekAccountUsage,
    hasDeepSeekApiKey,
    parseDeepSeekBalanceResponse,
} from './deepseekUsage';

describe('deepseekUsage', () => {
    it('detects DEEPSEEK_API_KEY mode', () => {
        expect(hasDeepSeekApiKey({ DEEPSEEK_API_KEY: 'sk-test-123' })).toBe(true);
        expect(hasDeepSeekApiKey({ DEEPSEEK_API_KEY: '   ' })).toBe(false);
        expect(hasDeepSeekApiKey({})).toBe(false);
    });

    it('returns unsupported capability with gentle explanation in DSH account login mode', async () => {
        const fetchFn = vi.fn();
        const snapshot = await fetchDeepSeekAccountUsage({
            env: {},
            fetchFn: fetchFn as any,
            now: () => 1_797_220_000_000,
        });

        expect(fetchFn).not.toHaveBeenCalled();
        expect(snapshot.provider).toBe('deepseek');
        expect(snapshot.capability).toBe('unsupported');
        expect(snapshot.errorKind).toBe('unsupported');
        expect(snapshot.errorMessage).toContain('DEEPSEEK_API_KEY');
    });

    it('fetches official /user/balance in API Key mode and maps balance fields', async () => {
        const fetchFn = vi.fn(async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                is_available: true,
                balance_infos: [
                    {
                        currency: 'CNY',
                        total_balance: '38.50',
                        granted_balance: '10.00',
                        topped_up_balance: '28.50',
                    },
                ],
            }),
        }));

        const snapshot = await fetchDeepSeekAccountUsage({
            env: { DEEPSEEK_API_KEY: 'sk-live-secret' },
            fetchFn: fetchFn as any,
            now: () => 1_797_220_000_000,
        });

        expect(fetchFn).toHaveBeenCalledWith(
            DEEPSEEK_BALANCE_URL,
            expect.objectContaining({
                method: 'GET',
                headers: expect.objectContaining({
                    Authorization: 'Bearer sk-live-secret',
                }),
            }),
        );
        expect(snapshot.provider).toBe('deepseek');
        expect(snapshot.source).toBe('api');
        expect(snapshot.capability).toBe('live-pull');
        expect(snapshot.errorKind).toBeUndefined();
        expect(snapshot.balance).toMatchObject({
            currency: 'CNY',
            total: 38.5,
            granted: 10,
            toppedUp: 28.5,
            isAvailable: true,
        });
    });

    it('maps 401/403 to notLoggedIn, 429 to rateLimited, and redacts API key on network error', async () => {
        const unauthorized = await fetchDeepSeekAccountUsage({
            env: { DEEPSEEK_API_KEY: 'sk-secret-key' },
            fetchFn: (async () => ({ ok: false, status: 401 })) as any,
        });
        expect(unauthorized.errorKind).toBe('notLoggedIn');

        const rateLimited = await fetchDeepSeekAccountUsage({
            env: { DEEPSEEK_API_KEY: 'sk-secret-key' },
            fetchFn: (async () => ({ ok: false, status: 429 })) as any,
        });
        expect(rateLimited.errorKind).toBe('rateLimited');

        const failed = await fetchDeepSeekAccountUsage({
            env: { DEEPSEEK_API_KEY: 'sk-secret-key' },
            fetchFn: (async () => {
                throw new Error('connect failed for sk-secret-key');
            }) as any,
        });
        expect(failed.errorKind).toBe('failed');
        expect(failed.errorMessage).not.toContain('sk-secret-key');
        expect(failed.errorMessage).toContain('[REDACTED]');
    });

    it('prefers positive balance currency when multiple currencies are returned', () => {
        const snap = parseDeepSeekBalanceResponse({
            is_available: true,
            balance_infos: [
                { currency: 'CNY', total_balance: '0.00', granted_balance: '0.00', topped_up_balance: '0.00' },
                { currency: 'USD', total_balance: '12.34', granted_balance: '2.00', topped_up_balance: '10.34' },
            ],
        });
        expect(snap.balance?.currency).toBe('USD');
        expect(snap.balance?.total).toBe(12.34);
    });
});
