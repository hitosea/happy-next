import { afterEach, describe, expect, it } from 'vitest';
import {
    setScheduledTaskCompletionPushPolicy,
    shouldSuppressScheduledTaskCompletionPush,
} from './bootstrap';

describe('shouldSuppressScheduledTaskCompletionPush', () => {
    afterEach(() => {
        setScheduledTaskCompletionPushPolicy(null);
    });

    it('does not suppress when no scheduled run is in flight', () => {
        expect(shouldSuppressScheduledTaskCompletionPush()).toBe(false);
    });

    it('does not suppress when notifyPolicy is always', () => {
        setScheduledTaskCompletionPushPolicy('always');
        expect(shouldSuppressScheduledTaskCompletionPush()).toBe(false);
    });

    it('suppresses when notifyPolicy is on_error or never', () => {
        setScheduledTaskCompletionPushPolicy('on_error');
        expect(shouldSuppressScheduledTaskCompletionPush()).toBe(true);

        setScheduledTaskCompletionPushPolicy('never');
        expect(shouldSuppressScheduledTaskCompletionPush()).toBe(true);
    });

    it('stops suppressing once the session moves past the run', () => {
        setScheduledTaskCompletionPushPolicy('never');
        setScheduledTaskCompletionPushPolicy(null);
        expect(shouldSuppressScheduledTaskCompletionPush()).toBe(false);
    });
});
