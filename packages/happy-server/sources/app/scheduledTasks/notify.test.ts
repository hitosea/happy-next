import { describe, expect, it } from 'vitest';
import { shouldSendScheduledTaskErrorPush } from './notify';

describe('shouldSendScheduledTaskErrorPush', () => {
    it('returns true for always and on_error', () => {
        expect(shouldSendScheduledTaskErrorPush('always')).toBe(true);
        expect(shouldSendScheduledTaskErrorPush('on_error')).toBe(true);
    });

    it('returns false for never or missing policy', () => {
        expect(shouldSendScheduledTaskErrorPush('never')).toBe(false);
        expect(shouldSendScheduledTaskErrorPush(null)).toBe(false);
        expect(shouldSendScheduledTaskErrorPush(undefined)).toBe(false);
    });
});
