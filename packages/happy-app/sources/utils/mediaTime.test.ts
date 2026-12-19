import { describe, expect, it } from 'vitest';
import { formatMediaTime } from './mediaTime';

describe('formatMediaTime', () => {
    it('formats seconds, minutes and hours as a player clock', () => {
        expect(formatMediaTime(0)).toBe('0:00');
        expect(formatMediaTime(7.8)).toBe('0:07');
        expect(formatMediaTime(65)).toBe('1:05');
        expect(formatMediaTime(3600 + 5 * 60 + 9)).toBe('1:05:09');
    });

    it('clamps missing or invalid durations to zero', () => {
        expect(formatMediaTime(Number.NaN)).toBe('0:00');
        expect(formatMediaTime(Number.POSITIVE_INFINITY)).toBe('0:00');
        expect(formatMediaTime(-4)).toBe('0:00');
    });
});
