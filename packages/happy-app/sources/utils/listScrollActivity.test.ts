import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    LIST_SCROLL_IDLE_MS,
    LIST_SCROLL_MAX_DEFER_MS,
    cancelListScrollIdle,
    isListScrolling,
    noteListScrolling,
    resetListScrollActivityForTests,
    runWhenListScrollIdle,
} from './listScrollActivity';

describe('listScrollActivity', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        resetListScrollActivityForTests();
    });
    afterEach(() => {
        resetListScrollActivityForTests();
        vi.useRealTimers();
    });

    it('runs immediately when no list is scrolling', () => {
        const run = vi.fn();
        runWhenListScrollIdle('k', run);
        expect(run).toHaveBeenCalledTimes(1);
    });

    it('defers while scrolling and runs once the list settles', () => {
        noteListScrolling();
        expect(isListScrolling()).toBe(true);
        const run = vi.fn();
        runWhenListScrollIdle('k', run);
        expect(run).not.toHaveBeenCalled();
        vi.advanceTimersByTime(LIST_SCROLL_IDLE_MS + 20);
        expect(run).toHaveBeenCalledTimes(1);
    });

    it('coalesces by key so only the latest callback runs', () => {
        noteListScrolling();
        const first = vi.fn();
        const second = vi.fn();
        runWhenListScrollIdle('k', first);
        runWhenListScrollIdle('k', second);
        vi.advanceTimersByTime(LIST_SCROLL_IDLE_MS + 20);
        expect(first).not.toHaveBeenCalled();
        expect(second).toHaveBeenCalledTimes(1);
    });

    it('never waits longer than the max deferral under continuous scrolling', () => {
        noteListScrolling();
        const run = vi.fn();
        runWhenListScrollIdle('k', run);
        for (let t = 0; t < LIST_SCROLL_MAX_DEFER_MS + 100; t += 16) {
            noteListScrolling();
            vi.advanceTimersByTime(16);
        }
        expect(run).toHaveBeenCalledTimes(1);
    });

    it('cancel drops deferred work', () => {
        noteListScrolling();
        const run = vi.fn();
        runWhenListScrollIdle('k', run);
        cancelListScrollIdle('k');
        vi.advanceTimersByTime(LIST_SCROLL_MAX_DEFER_MS + 50);
        expect(run).not.toHaveBeenCalled();
    });
});
