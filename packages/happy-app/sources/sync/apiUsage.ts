import type { UsageGroupBy, UsageProvider } from 'happy-wire';
import { AuthCredentials } from '@/auth/tokenStorage';
import { computeUsagePeriodRange, type UsageTimePeriod } from '@/components/usage/usageDateUtils';
import { backoff } from '@/utils/time';
import { getServerUrl } from './serverConfig';

export interface UsageDataPoint {
    timestamp: number;
    tokens: Record<string, number>;
    cost: Record<string, number>;
    reportCount: number;
}

export interface UsageQueryParams {
    sessionId?: string;
    startTime?: number; // Unix timestamp in seconds
    endTime?: number;   // Unix timestamp in seconds
    groupBy?: UsageGroupBy;
    keys?: string[];
    providers?: UsageProvider[];
    machineIds?: string[];
    /** East-positive offset from UTC in minutes (e.g. UTC+8 = 480). */
    timezoneOffsetMinutes?: number;
}

export interface UsageResponse {
    usage: UsageDataPoint[];
    groupBy?: UsageGroupBy;
    totalReports?: number;
    source?: 'buckets' | 'legacy';
}

/**
 * Query usage data from the server
 */
export async function queryUsage(
    credentials: AuthCredentials,
    params: UsageQueryParams = {}
): Promise<UsageResponse> {
    const API_ENDPOINT = getServerUrl();
    
    return await backoff(async () => {
        const response = await fetch(`${API_ENDPOINT}/v1/usage/query`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${credentials.token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(params)
        });

        if (!response.ok) {
            if (response.status === 404 && params.sessionId) {
                throw new Error('Session not found');
            }
            throw new Error(`Failed to query usage: ${response.status}`);
        }

        const data = await response.json() as UsageResponse;
        return data;
    });
}

/**
 * Helper function to get usage for a specific time period aligned to local calendar boundaries.
 */
export async function getUsageForPeriod(
    credentials: AuthCredentials,
    period: UsageTimePeriod,
    sessionId?: string,
    providers?: UsageProvider[],
    selectedDate?: Date,
): Promise<UsageResponse> {
    // East-positive offset in minutes (UTC+8 => +480, UTC-5 => -300)
    const timezoneOffsetMinutes = -new Date().getTimezoneOffset();
    const { startTime, endTime, groupBy } = computeUsagePeriodRange(period, selectedDate);
    // Send legacy keys alongside providers for compatibility with older servers
    const keys = providers && providers.length > 0 ? providers.map((p) => `${p}-session`) : undefined;

    return queryUsage(credentials, {
        sessionId,
        startTime,
        endTime,
        groupBy,
        providers,
        keys,
        timezoneOffsetMinutes,
    });
}

/**
 * Calculate total tokens from usage data
 */
export function calculateTotals(usage: UsageDataPoint[]): {
    totalTokens: number;
    tokensByType: Record<string, number>;
} {
    const result = {
        totalTokens: 0,
        tokensByType: {} as Record<string, number>,
    };

    for (const dataPoint of usage) {
        // Use 'total' key for the aggregate; fall back to summing all keys
        const total = dataPoint.tokens['total'];
        if (typeof total === 'number') {
            result.totalTokens += total;
        }

        for (const [key, tokens] of Object.entries(dataPoint.tokens)) {
            if (typeof tokens === 'number' && key !== 'total') {
                result.tokensByType[key] = (result.tokensByType[key] || 0) + tokens;
            }
        }
    }

    return result;
}
