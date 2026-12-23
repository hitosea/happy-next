import { afterEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';
import {
    clearCliRuntimeFeatureFlagsCache,
    DEFAULT_CLI_RUNTIME_FEATURE_FLAGS,
    getCachedCliRuntimeFeatureFlags,
    getCliRuntimeFeatureFlags,
} from './accountFeatureFlags';

vi.mock('axios', () => ({
    default: {
        get: vi.fn(),
    },
}));

const mockedAxiosGet = vi.mocked(axios.get);

function encodeKv(payload: Record<string, unknown>): string {
    return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

describe('accountFeatureFlags', () => {
    afterEach(() => {
        clearCliRuntimeFeatureFlagsCache();
        vi.clearAllMocks();
    });

    it('defaults cliAutoUpdateEnabled to false while keeping existing runtime flags true', async () => {
        expect(DEFAULT_CLI_RUNTIME_FEATURE_FLAGS).toEqual({
            claudeIdleCompactionEnabled: true,
            idleSubprocessStopEnabled: true,
            idleSessionHibernateEnabled: true,
            cliAutoUpdateEnabled: false,
        });
        expect(await getCliRuntimeFeatureFlags(null)).toEqual(DEFAULT_CLI_RUNTIME_FEATURE_FLAGS);
        expect(getCachedCliRuntimeFeatureFlags(undefined)).toEqual(DEFAULT_CLI_RUNTIME_FEATURE_FLAGS);
    });

    it('parses runtime feature flags from KV and falls back safely when omitted or invalid', async () => {
        mockedAxiosGet.mockResolvedValueOnce({
            data: {
                value: encodeKv({
                    claudeIdleCompactionEnabled: false,
                    idleSubprocessStopEnabled: true,
                    idleSessionHibernateEnabled: false,
                    cliAutoUpdateEnabled: true,
                }),
            },
        });

        const enabledFlags = await getCliRuntimeFeatureFlags('token-1', { serverUrl: 'https://example.test' });
        expect(enabledFlags).toEqual({
            claudeIdleCompactionEnabled: false,
            idleSubprocessStopEnabled: true,
            idleSessionHibernateEnabled: false,
            cliAutoUpdateEnabled: true,
        });

        // Omitted fields in older app KV payload fall back to defaults
        mockedAxiosGet.mockResolvedValueOnce({
            data: {
                value: encodeKv({
                    claudeIdleCompactionEnabled: true,
                    idleSubprocessStopEnabled: false,
                }),
            },
        });
        const legacyFlags = await getCliRuntimeFeatureFlags('token-1', {
            forceRefresh: true,
            serverUrl: 'https://example.test',
        });
        expect(legacyFlags).toEqual({
            claudeIdleCompactionEnabled: true,
            idleSubprocessStopEnabled: false,
            idleSessionHibernateEnabled: true,
            cliAutoUpdateEnabled: false,
        });

        // Non-boolean value falls back to default
        mockedAxiosGet.mockResolvedValueOnce({
            data: {
                value: encodeKv({
                    idleSessionHibernateEnabled: 'no',
                    cliAutoUpdateEnabled: 'yes',
                }),
            },
        });
        const invalidFlags = await getCliRuntimeFeatureFlags('token-1', {
            forceRefresh: true,
            serverUrl: 'https://example.test',
        });
        expect(invalidFlags.idleSessionHibernateEnabled).toBe(true);
        expect(invalidFlags.cliAutoUpdateEnabled).toBe(false);
    });

    it('uses cache within TTL, supports forceRefresh, and retains cached values on transient error', async () => {
        mockedAxiosGet.mockResolvedValueOnce({
            data: {
                value: encodeKv({ cliAutoUpdateEnabled: true }),
            },
        });

        const first = await getCliRuntimeFeatureFlags('token-2', { serverUrl: 'https://example.test' });
        const second = await getCliRuntimeFeatureFlags('token-2', { serverUrl: 'https://example.test' });
        expect(first.cliAutoUpdateEnabled).toBe(true);
        expect(second.cliAutoUpdateEnabled).toBe(true);
        expect(mockedAxiosGet).toHaveBeenCalledTimes(1);

        mockedAxiosGet.mockRejectedValueOnce(new Error('network error'));
        const afterError = await getCliRuntimeFeatureFlags('token-2', {
            forceRefresh: true,
            serverUrl: 'https://example.test',
        });
        expect(afterError.cliAutoUpdateEnabled).toBe(true);
        expect(mockedAxiosGet).toHaveBeenCalledTimes(2);
    });
});
