import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    DEFAULT_IDLE_SUBPROCESS_STOP_MS,
    IdleSubprocessController,
} from './idleSubprocessStop';

describe('IdleSubprocessController (60-minute idle inner-subprocess stop)', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('defaults to 60 minutes, stops when idle + enabled, and cancels cleanly on new activity', async () => {
        expect(DEFAULT_IDLE_SUBPROCESS_STOP_MS).toBe(60 * 60_000);
        const onIdleStop = vi.fn(async () => {});
        let enabled = true;
        let canStop = true;

        const ctrl = new IdleSubprocessController({
            isEnabled: async () => enabled,
            canStop: () => canStop,
            onIdleStop,
        });

        // Arm then disarm before 60m -> does not fire
        ctrl.arm();
        await vi.advanceTimersByTimeAsync(59 * 60_000);
        ctrl.disarm();
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(onIdleStop).not.toHaveBeenCalled();

        // Arm full 60m -> fires once
        ctrl.arm();
        await vi.advanceTimersByTimeAsync(60 * 60_000);
        expect(onIdleStop).toHaveBeenCalledTimes(1);

        // Disabled via /settings/features -> skips
        enabled = false;
        ctrl.arm();
        await vi.advanceTimersByTimeAsync(60 * 60_000);
        expect(onIdleStop).toHaveBeenCalledTimes(1);

        // Adaptive Gemini guard (canStop() === false when loadSession unsupported) -> skips
        enabled = true;
        canStop = false;
        ctrl.arm();
        await vi.advanceTimersByTimeAsync(60 * 60_000);
        expect(onIdleStop).toHaveBeenCalledTimes(1);

        ctrl.dispose();
    });
});
