import { Animated, AppState } from 'react-native';

/**
 * Shared synchronized stepped pulse clock for Android.
 *
 * Previously each pulsing StatusDot / TextShimmer ran its own
 * `Animated.loop(Animated.sequence([Animated.timing(duration: 0), Animated.delay(holdMs), ...]))`.
 * With 15–20 active sessions, that created ~160 native animation nodes/sec on the Main UI thread
 * (`NativeAnimatedModule.createAnimatedNode` accounted for >50% of all idle UI thread CPU on
 * Huawei Mate 60) and woke RenderThread independently on unsynchronized frames.
 *
 * Instead, all subscribers sharing the same cadence `(halfMs, steps, restMs)` share a single
 * timer and update their `Animated.Value` directly via `setValue()` on the same tick — zero
 * `createAnimatedNode` churn, one synchronized repaint per step, and automatically paused while
 * the app is not active.
 */

type PulseSubscriber = {
    value: Animated.Value;
    from: number;
    to: number;
};

type PulseClock = {
    key: string;
    levels: number[]; // Normalized 0..1 curve across one cycle
    stepMs: number;
    restMs: number;
    phase: number; // 0..levels.length (index === levels.length means resting at `from`)
    timer: ReturnType<typeof setTimeout> | null;
    subscribers: Set<PulseSubscriber>;
};

const clocks = new Map<string, PulseClock>();
let appActive = AppState.currentState === 'active';
let appStateSubscribed = false;

function ensureAppStateSubscription() {
    if (appStateSubscribed) return;
    appStateSubscribed = true;
    AppState.addEventListener('change', (nextState) => {
        const nextActive = nextState === 'active';
        if (nextActive === appActive) return;
        appActive = nextActive;
        for (const clock of clocks.values()) {
            if (appActive && clock.subscribers.size > 0 && clock.timer === null) {
                scheduleNextTick(clock, clock.stepMs);
            } else if (!appActive && clock.timer !== null) {
                clearTimeout(clock.timer);
                clock.timer = null;
            }
        }
    });
}

function buildNormalizedLevels(steps: number): number[] {
    const safeSteps = Math.max(1, Math.round(steps));
    const levels: number[] = [];
    for (let i = 1; i <= safeSteps; i++) {
        levels.push((1 - Math.cos(Math.PI * i / safeSteps)) / 2);
    }
    for (let i = safeSteps - 1; i >= 1; i--) {
        levels.push(levels[i - 1]);
    }
    levels.push(0);
    return levels;
}

function applyPhase(clock: PulseClock) {
    const t = clock.phase < clock.levels.length ? clock.levels[clock.phase] : 0;
    for (const sub of clock.subscribers) {
        sub.value.setValue(sub.from + (sub.to - sub.from) * t);
    }
}

function scheduleNextTick(clock: PulseClock, delayMs: number) {
    if (!appActive || clock.subscribers.size === 0) {
        clock.timer = null;
        return;
    }
    clock.timer = setTimeout(() => {
        clock.timer = null;
        if (!appActive || clock.subscribers.size === 0) return;

        applyPhase(clock);

        const atEndOfWave = clock.phase === clock.levels.length - 1;
        if (atEndOfWave && clock.restMs > 0) {
            clock.phase = 0;
            scheduleNextTick(clock, clock.stepMs + clock.restMs);
        } else {
            clock.phase = (clock.phase + 1) % clock.levels.length;
            scheduleNextTick(clock, clock.stepMs);
        }
    }, Math.max(16, Math.round(delayMs)));
}

function getOrCreateClock(halfMs: number, steps: number, restMs: number): PulseClock {
    const key = `${halfMs}:${steps}:${restMs}`;
    let clock = clocks.get(key);
    if (!clock) {
        const levels = buildNormalizedLevels(steps);
        const stepMs = (halfMs * 2) / levels.length;
        clock = {
            key,
            levels,
            stepMs,
            restMs,
            phase: 0,
            timer: null,
            subscribers: new Set(),
        };
        clocks.set(key, clock);
    }
    return clock;
}

export function steppedPulse(
    value: Animated.Value,
    from: number,
    to: number,
    halfMs: number,
    steps: number,
    restMs = 0,
): Animated.CompositeAnimation {
    let activeSubscriber: PulseSubscriber | null = null;
    let activeClock: PulseClock | null = null;

    const stop = () => {
        if (!activeSubscriber || !activeClock) return;
        activeClock.subscribers.delete(activeSubscriber);
        if (activeClock.subscribers.size === 0) {
            if (activeClock.timer !== null) {
                clearTimeout(activeClock.timer);
                activeClock.timer = null;
            }
            clocks.delete(activeClock.key);
        }
        activeSubscriber = null;
        activeClock = null;
    };

    return {
        start: () => {
            stop();
            ensureAppStateSubscription();
            // Attach this Animated.Value (and its AnimatedProps) to NativeAnimatedModule ONCE via
            // a zero-duration native-driver timing. Without this, subsequent `value.setValue()`
            // calls fall back to JS-driven `setNativeProps` -> full Fabric `ShadowTree::tryCommit`.
            // Once `__isNative` is true, `value.setValue()` dispatches a lightweight
            // `setAnimatedNodeValue` directly to the existing native node with zero node creation
            // and zero ShadowTree commits.
            Animated.timing(value, { toValue: from, duration: 0, useNativeDriver: true }).start();
            const clock = getOrCreateClock(halfMs, steps, restMs);
            const subscriber: PulseSubscriber = { value, from, to };
            activeClock = clock;
            activeSubscriber = subscriber;
            clock.subscribers.add(subscriber);
            if (appActive && clock.timer === null) {
                scheduleNextTick(clock, clock.stepMs);
            }
        },
        stop,
        reset: () => {
            stop();
            value.setValue(from);
        },
    };
}
