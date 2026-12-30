import { describe, expect, it, vi } from 'vitest';
import { exponentialBackoffDelay } from './time';

describe('exponentialBackoffDelay', () => {
    it('scales upper bound from minDelay up to maxDelay and caps at maxFailureCount', () => {
        const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(1);
        try {
            expect(exponentialBackoffDelay(0, 250, 1000, 10)).toBe(250);
            expect(exponentialBackoffDelay(5, 250, 1000, 10)).toBe(625);
            expect(exponentialBackoffDelay(10, 250, 1000, 10)).toBe(1000);
            expect(exponentialBackoffDelay(50, 250, 1000, 10)).toBe(1000);
        } finally {
            randomSpy.mockRestore();
        }
    });
});
