import { describe, expect, it } from 'vitest';
import { aggregateUsageBucketRows, computeLocalBucketTimestampSeconds } from './usageAggregation';

describe('usageAggregation', () => {
    it('groups UTC hourly buckets into the user local day using timezoneOffsetMinutes', () => {
        // 2026-11-30T15:00:00Z = 2026-11-30 23:00 +08:00 (still Nov 30 locally)
        // 2026-11-30T16:00:00Z = 2026-12-01 00:00 +08:00 (already Dec 1 locally)
        // 2026-11-30T17:00:00Z = 2026-12-01 01:00 +08:00 (Dec 1 locally, second machine)
        const rows = [
            {
                bucketStart: new Date('2026-11-30T15:00:00.000Z'),
                data: { tokens: { total: 100, input: 60, output: 40 }, cost: { total: 0 } },
            },
            {
                bucketStart: new Date('2026-11-30T16:00:00.000Z'),
                data: { tokens: { total: 200, input: 120, output: 80 }, cost: { total: 0 } },
            },
            {
                bucketStart: new Date('2026-11-30T17:00:00.000Z'),
                data: { tokens: { total: 300, input: 200, output: 100 }, cost: { total: 0 } },
            },
        ];

        const result = aggregateUsageBucketRows(rows, 'day', 480);
        expect(result).toHaveLength(2);
        // Nov 30 00:00 +08:00 === 2026-11-29T16:00:00Z
        expect(result[0].timestamp).toBe(Date.parse('2026-11-29T16:00:00.000Z') / 1000);
        expect(result[0].tokens).toEqual({ total: 100, input: 60, output: 40 });
        expect(result[0].reportCount).toBe(1);

        // Dec 1 00:00 +08:00 === 2026-11-30T16:00:00Z
        expect(result[1].timestamp).toBe(Date.parse('2026-11-30T16:00:00.000Z') / 1000);
        expect(result[1].tokens).toEqual({ total: 500, input: 320, output: 180 });
        expect(result[1].reportCount).toBe(2);
    });

    it('merges multiple machines within the same hour when groupBy=hour', () => {
        const ts = new Date('2026-12-01T02:00:00.000Z');
        const result = aggregateUsageBucketRows(
            [
                { bucketStart: ts, data: { tokens: { total: 1000, input: 400, output: 100, cache_read: 500 }, cost: { total: 0 } } },
                { bucketStart: ts, data: { tokens: { total: 500, input: 200, output: 50, cache_read: 250 }, cost: { total: 0 } } },
            ],
            'hour',
            480,
        );
        expect(result).toHaveLength(1);
        expect(result[0].timestamp).toBe(ts.getTime() / 1000);
        expect(result[0].tokens).toEqual({ total: 1500, input: 600, output: 150, cache_read: 750 });
        expect(result[0].reportCount).toBe(2);
    });

    it('handles negative UTC offsets (e.g. America/New_York UTC-5)', () => {
        // 2026-12-01T04:00:00Z = 2026-11-30 23:00 -05:00 -> local Nov 30 midnight = 2026-11-30T05:00:00Z
        const ts = computeLocalBucketTimestampSeconds(Date.parse('2026-12-01T04:00:00.000Z'), 'day', -300);
        expect(ts).toBe(Date.parse('2026-11-30T05:00:00.000Z') / 1000);
    });

    it('groups UTC hourly buckets into local calendar months across month and year boundaries', () => {
        // In UTC+8 (+480):
        // 2026-11-30T15:00:00Z = 2026-11-30 23:00 +08:00 -> Nov 2026
        // 2026-11-30T16:00:00Z = 2026-12-01 00:00 +08:00 -> Dec 2026
        // 2026-12-31T15:00:00Z = 2026-12-31 23:00 +08:00 -> Dec 2026
        // 2026-12-31T16:00:00Z = 2027-01-01 00:00 +08:00 -> Jan 2027
        const rows = [
            {
                bucketStart: new Date('2026-11-30T15:00:00.000Z'),
                data: { tokens: { total: 100, input: 60, output: 40 }, cost: { total: 0 } },
            },
            {
                bucketStart: new Date('2026-11-30T16:00:00.000Z'),
                data: { tokens: { total: 200, input: 120, output: 80 }, cost: { total: 0 } },
            },
            {
                bucketStart: new Date('2026-12-31T15:00:00.000Z'),
                data: { tokens: { total: 300, input: 180, output: 120 }, cost: { total: 0 } },
            },
            {
                bucketStart: new Date('2026-12-31T16:00:00.000Z'),
                data: { tokens: { total: 400, input: 240, output: 160 }, cost: { total: 0 } },
            },
        ];

        const result = aggregateUsageBucketRows(rows, 'month', 480);
        expect(result).toHaveLength(3);

        // Nov 1 2026 00:00 +08:00 === 2026-10-31T16:00:00Z
        expect(result[0].timestamp).toBe(Date.parse('2026-10-31T16:00:00.000Z') / 1000);
        expect(result[0].tokens).toEqual({ total: 100, input: 60, output: 40 });
        expect(result[0].reportCount).toBe(1);

        // Dec 1 2026 00:00 +08:00 === 2026-11-30T16:00:00Z
        expect(result[1].timestamp).toBe(Date.parse('2026-11-30T16:00:00.000Z') / 1000);
        expect(result[1].tokens).toEqual({ total: 500, input: 300, output: 200 });
        expect(result[1].reportCount).toBe(2);

        // Jan 1 2027 00:00 +08:00 === 2026-12-31T16:00:00Z
        expect(result[2].timestamp).toBe(Date.parse('2026-12-31T16:00:00.000Z') / 1000);
        expect(result[2].tokens).toEqual({ total: 400, input: 240, output: 160 });
        expect(result[2].reportCount).toBe(1);
    });

    it('handles negative UTC offsets when grouping by month across year boundaries', () => {
        // 2027-01-01T04:00:00Z = 2026-12-31 23:00 -05:00 -> local Dec 1 2026 00:00 -05:00 === 2026-12-01T05:00:00Z
        const ts = computeLocalBucketTimestampSeconds(Date.parse('2027-01-01T04:00:00.000Z'), 'month', -300);
        expect(ts).toBe(Date.parse('2026-12-01T05:00:00.000Z') / 1000);
    });
});
