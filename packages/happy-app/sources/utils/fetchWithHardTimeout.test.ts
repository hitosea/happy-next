import { describe, expect, it, vi } from 'vitest';
import { fetchJsonWithHardTimeout } from './fetchWithHardTimeout';

describe('fetchJsonWithHardTimeout', () => {
    it('resolves parsed JSON when fetch succeeds within timeout', async () => {
        const controller = new AbortController();
        const fetchImpl = vi.fn(async () => ({
            ok: true,
            status: 200,
            json: async () => ({ messages: [{ id: 'm1' }] }),
        }));

        const data = await fetchJsonWithHardTimeout<{ messages: Array<{ id: string }> }>({
            url: 'https://example.com/messages',
            controller,
            timeoutMs: 1000,
            errorLabel: 'Failed to fetch',
            fetchImpl,
        });

        expect(data).toEqual({ messages: [{ id: 'm1' }] });
    });

    it('throws HTTP status error when response is not ok', async () => {
        const controller = new AbortController();
        const fetchImpl = vi.fn(async () => ({
            ok: false,
            status: 503,
            json: async () => ({}),
        }));

        await expect(fetchJsonWithHardTimeout({
            url: 'https://example.com/messages',
            controller,
            timeoutMs: 1000,
            errorLabel: 'Failed to fetch',
            fetchImpl,
        })).rejects.toThrow('Failed to fetch: 503');
    });

    it('rejects immediately on external controller.abort() even if response.json() ignores abort (Android OkHttp hang)', async () => {
        const controller = new AbortController();
        const neverResolvingJson = new Promise(() => {});
        const fetchImpl = vi.fn(async () => ({
            ok: true,
            status: 200,
            json: () => neverResolvingJson,
        }));

        const pending = fetchJsonWithHardTimeout({
            url: 'https://example.com/messages',
            controller,
            timeoutMs: 60_000,
            errorLabel: 'Failed to fetch',
            fetchImpl,
        });

        // Allow fetchImpl to resolve and enter response.json()
        await Promise.resolve();
        controller.abort();

        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    });

    it('aborts controller and rejects on hard timeout even when fetch ignores signal', async () => {
        vi.useFakeTimers();
        try {
            const controller = new AbortController();
            const fetchImpl = vi.fn(() => new Promise<any>(() => {}));

            const pending = fetchJsonWithHardTimeout({
                url: 'https://example.com/messages',
                controller,
                timeoutMs: 200,
                errorLabel: 'Failed to fetch',
                fetchImpl,
            });

            const assertion = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
            await vi.advanceTimersByTimeAsync(200);
            await assertion;
            expect(controller.signal.aborted).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });

    it('rejects immediately when signal is already aborted', async () => {
        const controller = new AbortController();
        controller.abort();
        const fetchImpl = vi.fn();

        await expect(fetchJsonWithHardTimeout({
            url: 'https://example.com/messages',
            controller,
            timeoutMs: 1000,
            errorLabel: 'Failed to fetch',
            fetchImpl,
        })).rejects.toMatchObject({ name: 'AbortError' });
        expect(fetchImpl).not.toHaveBeenCalled();
    });
});
