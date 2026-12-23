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

    it('invokes onAfterIdle after stop or disabled skip so 90m hibernation arms independently, unless disarmed in-flight', async () => {
        const onIdleStop = vi.fn(async () => {});
        const onAfterIdle = vi.fn();
        let resolveEnabled: ((value: boolean) => void) | null = null;

        const ctrl = new IdleSubprocessController({
            idleMs: 1000,
            isEnabled: () => new Promise<boolean>((resolve) => {
                resolveEnabled = resolve;
            }),
            canStop: () => true,
            onIdleStop,
            onAfterIdle,
        });

        // Enabled -> stops subprocess and invokes onAfterIdle
        ctrl.arm();
        await vi.advanceTimersByTimeAsync(1000);
        resolveEnabled!(true);
        await vi.advanceTimersByTimeAsync(0);
        expect(onIdleStop).toHaveBeenCalledTimes(1);
        expect(onAfterIdle).toHaveBeenCalledTimes(1);

        // Disabled while still idle -> skips stop and still invokes onAfterIdle
        ctrl.arm();
        await vi.advanceTimersByTimeAsync(1000);
        resolveEnabled!(false);
        await vi.advanceTimersByTimeAsync(0);
        expect(onIdleStop).toHaveBeenCalledTimes(1);
        expect(onAfterIdle).toHaveBeenCalledTimes(2);

        // Disarmed while async isEnabled() is in flight -> does not invoke onAfterIdle
        ctrl.arm();
        await vi.advanceTimersByTimeAsync(1000);
        ctrl.disarm();
        resolveEnabled!(false);
        await vi.advanceTimersByTimeAsync(0);
        expect(onAfterIdle).toHaveBeenCalledTimes(2);

        ctrl.dispose();
    });
});
