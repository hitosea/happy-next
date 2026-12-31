import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    CHAT_END_THRESHOLD_PX,
    CHAT_JUMP_TOP_MARGIN_PX,
    CHAT_MAINTAIN_SCROLL_AT_END,
    chatEndThreshold,
    chatScrollToEndOptions,
    computeNativeJumpAlignment,
    computeNativeJumpExpectedOffset,
    createChatHistoryPager,
    createNativeJumpSettler,
    waitForChatHistoryLayout,
    type NativeJumpScrollCall,
} from './chatListScrollController';

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
}

function setup(maxAutoPages?: number) {
    const state = { oldestSeq: 1000 as number | null, hasMore: true, nearStart: true };
    const loadMore = vi.fn(async () => { state.oldestSeq = state.oldestSeq! - 1; });
    const waitForLayout = vi.fn(async () => true);
    const isJumping = vi.fn(() => false);
    const onError = vi.fn();
    const pager = createChatHistoryPager({ read: () => ({ ...state }), loadMore, waitForLayout, isJumping, onError, maxAutoPages });
    return { state, loadMore, waitForLayout, isJumping, onError, pager };
}

describe('native chat end threshold', () => {
    it.each([300, 400, 667, 800, 1000, 1400])('keeps the boundary at 100px for a %ipx viewport', (height) => {
        expect(chatEndThreshold(height) * height).toBeCloseTo(CHAT_END_THRESHOLD_PX);
        expect(80 <= chatEndThreshold(height) * height).toBe(true);
        expect(120 > chatEndThreshold(height) * height).toBe(true);
    });

    it('handles pre-layout and keyboard resize without an infinite threshold', () => {
        expect(chatEndThreshold(0)).toBe(0);
        expect(chatEndThreshold(800)).toBe(0.125);
        expect(chatEndThreshold(400)).toBe(0.25);
    });
});

describe('native chat return-to-bottom animation', () => {
    it.each([80, 500, 1600, 2400])('smoothly scrolls a nearby %ipx distance', (distance) => {
        expect(chatScrollToEndOptions({ contentLength: 10000, scroll: 10000 - 800 - distance, scrollLength: 800 }))
            .toEqual({ animated: true });
    });

    it('jumps directly beyond three viewports', () => {
        expect(chatScrollToEndOptions({ contentLength: 10000, scroll: 6799, scrollLength: 800 }))
            .toEqual({ animated: false });
    });

    it('uses the current viewport after opening the keyboard or rotating', () => {
        expect(chatScrollToEndOptions({ contentLength: 10000, scroll: 8000, scrollLength: 800 }).animated).toBe(true);
        expect(chatScrollToEndOptions({ contentLength: 10000, scroll: 8000, scrollLength: 400 }).animated).toBe(false);
    });

    it.each([
        { contentLength: 300, scroll: 0, scrollLength: 800 },
        { contentLength: 1000, scroll: 200, scrollLength: 800 },
        { contentLength: 1000, scroll: 201, scrollLength: 800 },
        { contentLength: 1000, scroll: 0, scrollLength: 0 },
    ])('does not animate an already-reached end or an unmeasured viewport: %j', (metrics) => {
        expect(chatScrollToEndOptions(metrics)).toEqual({ animated: false });
    });

    it('enables smooth incoming-message following without widening its 100px eligibility', () => {
        expect(CHAT_MAINTAIN_SCROLL_AT_END).toEqual({ animated: true });
        for (const height of [400, 800, 1200]) {
            const followDistance = chatEndThreshold(height) * height;
            expect(80 <= followDistance).toBe(true);
            expect(120 <= followDistance).toBe(false);
        }
    });
});

describe('native chat history paging', () => {
    it('continues short pages without another reached-edge event, stopping once away from the top', async () => {
        const f = setup();
        f.waitForLayout.mockImplementation(async () => {
            if (f.loadMore.mock.calls.length === 3) f.state.nearStart = false;
            return true;
        });
        await f.pager.loadNearStart();
        expect(f.loadMore).toHaveBeenCalledTimes(3);
        expect(f.waitForLayout).toHaveBeenCalledTimes(3);
    });

    it('uses cursor progress even when a page has no visible messages', async () => {
        const f = setup();
        f.loadMore.mockImplementation(async () => {
            f.state.oldestSeq! -= 10;
            if (f.state.oldestSeq === 970) f.state.hasMore = false;
        });
        await f.pager.loadNearStart();
        expect(f.loadMore).toHaveBeenCalledTimes(3);
    });

    it('waits for the committed layout before deciding to load another page', async () => {
        const f = setup();
        const layout = deferred<boolean>();
        f.waitForLayout.mockReturnValue(layout.promise);
        const work = f.pager.loadNearStart();
        await vi.waitFor(() => expect(f.waitForLayout).toHaveBeenCalledOnce());
        expect(f.loadMore).toHaveBeenCalledOnce();
        f.state.nearStart = false;
        layout.resolve(true);
        await work;
        expect(f.loadMore).toHaveBeenCalledOnce();
    });

    it('coalesces repeated edge events and a minimap request into the same page', async () => {
        const f = setup();
        const network = deferred<void>();
        f.loadMore.mockImplementation(async () => { await network.promise; f.state.oldestSeq = f.state.oldestSeq! - 1; });
        const automatic = f.pager.loadNearStart();
        expect(f.pager.loadNearStart()).toBe(automatic);
        await vi.waitFor(() => expect(f.loadMore).toHaveBeenCalledOnce());
        const jumpPage = f.pager.loadNext();
        expect(f.pager.loadNext()).toBe(jumpPage);
        f.isJumping.mockReturnValue(true);
        network.resolve();
        await Promise.all([automatic, jumpPage]);
        expect(f.loadMore).toHaveBeenCalledOnce();
    });

    it('lets minimap load beyond the top threshold but pauses automatic loading during a jump', async () => {
        const f = setup();
        f.isJumping.mockReturnValue(true);
        await f.pager.loadNearStart();
        expect(f.loadMore).not.toHaveBeenCalled();
        f.state.nearStart = false;
        expect(await f.pager.loadNext()).toBe(true);
        expect(f.loadMore).toHaveBeenCalledOnce();
        expect(f.waitForLayout).not.toHaveBeenCalled();
    });

    it.each([null, 1000, 1001])('stops when the cursor does not advance (%s)', async (cursor) => {
        const f = setup();
        f.loadMore.mockImplementation(async () => { f.state.oldestSeq = cursor; });
        await f.pager.loadNearStart();
        expect(f.loadMore).toHaveBeenCalledOnce();
        expect(f.waitForLayout).not.toHaveBeenCalled();
    });

    it('stops on rejection and allows a later user-triggered retry', async () => {
        const f = setup();
        const error = new Error('offline');
        f.loadMore.mockRejectedValueOnce(error);
        await f.pager.loadNearStart();
        expect(f.loadMore).toHaveBeenCalledOnce();
        expect(f.onError).toHaveBeenCalledWith(error);
        expect(await f.pager.loadNext()).toBe(true);
        expect(f.loadMore).toHaveBeenCalledTimes(2);
    });

    it('handles a synchronous exception without leaving the loading lock set', async () => {
        const f = setup();
        f.loadMore.mockImplementationOnce(() => { throw new Error('sync failure'); });
        expect(await f.pager.loadNext()).toBe(false);
        expect(await f.pager.loadNext()).toBe(true);
    });

    it('does not load without a cursor, more history, or proximity to the top', async () => {
        const f = setup();
        f.state.oldestSeq = null;
        await f.pager.loadNearStart();
        f.state.oldestSeq = 100;
        f.state.hasMore = false;
        await f.pager.loadNearStart();
        f.state.hasMore = true;
        f.state.nearStart = false;
        await f.pager.loadNearStart();
        expect(f.loadMore).not.toHaveBeenCalled();
    });

    it('caps each automatic burst even if every page is hidden or very short', async () => {
        const f = setup();
        await f.pager.loadNearStart();
        expect(f.loadMore).toHaveBeenCalledTimes(20);
    });

    it('stops if layout does not settle', async () => {
        const f = setup();
        f.waitForLayout.mockResolvedValue(false);
        await f.pager.loadNearStart();
        expect(f.loadMore).toHaveBeenCalledOnce();
    });

    it('stops an in-flight burst when the session unmounts', async () => {
        const f = setup();
        const network = deferred<void>();
        f.loadMore.mockImplementation(async () => { await network.promise; f.state.oldestSeq = f.state.oldestSeq! - 1; });
        const work = f.pager.loadNearStart();
        await vi.waitFor(() => expect(f.loadMore).toHaveBeenCalledOnce());
        f.pager.dispose();
        network.resolve();
        await work;
        expect(f.waitForLayout).not.toHaveBeenCalled();
        expect(await f.pager.loadNext()).toBe(false);
        expect(f.loadMore).toHaveBeenCalledOnce();
    });
});

describe('history layout settling', () => {
    afterEach(() => vi.useRealTimers());

    it('waits through a delayed commit and measurement changes', async () => {
        vi.useFakeTimers();
        const readGeometry = vi.fn<() => string | null>()
            .mockReturnValueOnce(null).mockReturnValueOnce('1000:0:800')
            .mockReturnValueOnce('1200:200:800').mockReturnValue('1200:200:800');
        const work = waitForChatHistoryLayout({ readGeometry, isCancelled: () => false });
        await vi.runAllTimersAsync();
        expect(await work).toBe(true);
        expect(readGeometry).toHaveBeenCalledTimes(4);
    });

    it('times out rather than using stale list data', async () => {
        vi.useFakeTimers();
        const work = waitForChatHistoryLayout({ readGeometry: () => null, isCancelled: () => false });
        await vi.runAllTimersAsync();
        expect(await work).toBe(false);
    });

    it('cancels without reading an unmounted list', async () => {
        vi.useFakeTimers();
        let cancelled = false;
        const readGeometry = vi.fn(() => '1000:0:800');
        const work = waitForChatHistoryLayout({ readGeometry, isCancelled: () => cancelled });
        cancelled = true;
        await vi.runAllTimersAsync();
        expect(await work).toBe(false);
        expect(readGeometry).not.toHaveBeenCalled();
    });
});

describe('native chat jump alignment', () => {
    it('centers short messages within the usable viewport between topInset and bottomInset', () => {
        const alignment = computeNativeJumpAlignment({
            viewportHeight: 800,
            itemSize: 100,
            topInset: 100,
            bottomInset: 90,
        });
        expect(alignment).toEqual({
            viewPosition: 0.5,
            viewOffset: 50,
            viewPositionFallback: 'start',
            topAligned: false,
        });

        // Visible area is [100, 710], center is 405. For itemSize=100, itemTop should land at 355.
        // itemPosition=2000, headerSize=132 -> itemTop=2132 -> scroll=2132-355=1777.
        const expected = computeNativeJumpExpectedOffset({
            itemPosition: 2000,
            itemSize: 100,
            headerSize: 132,
            viewportHeight: 800,
            contentLength: 5000,
            topInset: 100,
            bottomInset: 90,
        });
        expect(expected).toBe(1777);
    });

    it('top-aligns tall messages below topInset + margin so they open at their beginning', () => {
        // Usable height = 800 - 100 - 90 = 610; threshold = 610 - 32 = 578.
        const alignment = computeNativeJumpAlignment({
            viewportHeight: 800,
            itemSize: 1200,
            topInset: 100,
            bottomInset: 90,
        });
        expect(alignment).toEqual({
            viewPosition: 0,
            viewOffset: 100 + CHAT_JUMP_TOP_MARGIN_PX,
            topAligned: true,
        });

        // itemTop = 2132; top should land at 116 -> scroll = 2016.
        const expected = computeNativeJumpExpectedOffset({
            itemPosition: 2000,
            itemSize: 1200,
            headerSize: 132,
            viewportHeight: 800,
            contentLength: 5000,
            topInset: 100,
            bottomInset: 90,
        });
        expect(expected).toBe(2016);
    });

    it('uses centered alignment with start fallback while item size is not yet measured', () => {
        expect(computeNativeJumpAlignment({
            viewportHeight: 800,
            itemSize: undefined,
            topInset: 96,
            bottomInset: 80,
        })).toEqual({
            viewPosition: 0.5,
            viewOffset: 48,
            viewPositionFallback: 'start',
            topAligned: false,
        });
    });

    it('clamps expected offset to the reachable scroll range', () => {
        expect(computeNativeJumpExpectedOffset({
            itemPosition: 0,
            itemSize: 100,
            headerSize: 100,
            viewportHeight: 800,
            contentLength: 3000,
            topInset: 100,
            bottomInset: 90,
        })).toBe(0);

        expect(computeNativeJumpExpectedOffset({
            itemPosition: 2700,
            itemSize: 100,
            headerSize: 100,
            viewportHeight: 800,
            contentLength: 3000,
            topInset: 100,
            bottomInset: 90,
        })).toBe(2200);
    });
});

describe('native chat jump settler', () => {
    afterEach(() => vi.useRealTimers());

    it('waits until the list is ready before dispatching scrollToIndex', async () => {
        vi.useFakeTimers();
        let ready = false;
        let scroll = 4200;
        const calls: NativeJumpScrollCall[] = [];
        const settler = createNativeJumpSettler<{ id: string }>({
            isListReady: () => ready,
            resolveKey: (target) => target.id,
            revealFolded: vi.fn(),
            readList: () => ({
                scroll,
                scrollLength: 800,
                contentLength: 5000,
                headerSize: 132,
                topInset: 100,
                bottomInset: 90,
                indexByKey: (key) => (key === 'm5' ? 5 : undefined),
                measuredSizeByKey: () => 100,
                positionAtIndex: () => 2000,
            }),
            scrollToIndex: (call) => {
                calls.push(call);
                scroll = 1777;
            },
        });

        settler.start({ id: 'm5' });
        expect(settler.isSettling()).toBe(true);
        expect(calls).toHaveLength(0);

        ready = true;
        settler.notifyListReady();
        expect(calls).toHaveLength(1);
        expect(calls[0]).toEqual({
            index: 5,
            animated: false,
            viewPosition: 0.5,
            viewOffset: 50,
            viewPositionFallback: 'start',
        });

        await vi.runAllTimersAsync();
        expect(settler.isSettling()).toBe(false);
        expect(calls).toHaveLength(1);
    });

    it('re-aligns to the top when an initially unmeasured row measures taller than the viewport', async () => {
        vi.useFakeTimers();
        let measuredSize: number | undefined = undefined;
        let itemPosition = 1200; // Initial estimate before rows above finish measuring.
        let scroll = 4200;
        const calls: NativeJumpScrollCall[] = [];

        const settler = createNativeJumpSettler<{ id: string }>({
            isListReady: () => true,
            resolveKey: (target) => target.id,
            revealFolded: vi.fn(),
            readList: () => ({
                scroll,
                scrollLength: 800,
                contentLength: 8000,
                headerSize: 132,
                topInset: 100,
                bottomInset: 90,
                indexByKey: () => 10,
                measuredSizeByKey: () => measuredSize,
                positionAtIndex: () => itemPosition,
            }),
            scrollToIndex: (call) => {
                calls.push(call);
                if (calls.length === 1) {
                    // Initial jump uses estimate; native layout then measures surrounding rows + tall target.
                    scroll = 1000;
                    measuredSize = 1500;
                    itemPosition = 2600;
                } else {
                    // Top-aligned target lands at itemTop (2732) - (100 + 16) = 2616.
                    scroll = 2616;
                }
            },
        });

        settler.start({ id: 'tall' });
        expect(calls).toHaveLength(1);
        expect(calls[0].viewPosition).toBe(0.5);

        await vi.runAllTimersAsync();
        expect(calls).toHaveLength(2);
        expect(calls[1]).toEqual({
            index: 10,
            animated: false,
            viewPosition: 0,
            viewOffset: 116,
        });
        expect(settler.isSettling()).toBe(false);
    });

    it('unfolds a hidden row, waits for LegendList data commit, and falls back to nearest on miss', async () => {
        vi.useFakeTimers();
        let revealed = false;
        let committed = false;
        let scroll = 0;
        const revealFolded = vi.fn(() => { revealed = true; });
        const calls: NativeJumpScrollCall[] = [];

        const settler = createNativeJumpSettler<{ id: string }>({
            isListReady: () => true,
            resolveKey: (target) => (revealed ? target.id : null),
            revealFolded,
            readList: () => ({
                scroll,
                scrollLength: 800,
                contentLength: 4000,
                headerSize: 32,
                topInset: 0,
                bottomInset: 0,
                indexByKey: (key) => (committed && key === 'folded' ? 2 : undefined),
                measuredSizeByKey: () => 120,
                positionAtIndex: () => 900,
            }),
            scrollToIndex: (call) => {
                calls.push(call);
                // 900 + 32 - (800 - 120) / 2 = 592
                scroll = 592;
            },
        });

        settler.start({ id: 'folded' });
        expect(revealFolded).toHaveBeenCalledWith({ id: 'folded' });
        expect(calls).toHaveLength(0);

        committed = true;
        await vi.runAllTimersAsync();
        expect(calls).toHaveLength(1);
        expect(settler.isSettling()).toBe(false);
    });

    it('yields immediately when cancelled by a user drag', async () => {
        vi.useFakeTimers();
        const calls: NativeJumpScrollCall[] = [];
        const settler = createNativeJumpSettler<{ id: string }>({
            isListReady: () => true,
            resolveKey: (target) => target.id,
            revealFolded: vi.fn(),
            readList: () => ({
                scroll: 0,
                scrollLength: 800,
                contentLength: 5000,
                headerSize: 32,
                topInset: 0,
                bottomInset: 0,
                indexByKey: () => 3,
                measuredSizeByKey: () => undefined,
                positionAtIndex: () => 1500,
            }),
            scrollToIndex: (call) => calls.push(call),
        });

        settler.start({ id: 'm3' });
        expect(calls).toHaveLength(1);
        expect(settler.isSettling()).toBe(true);

        settler.cancel();
        expect(settler.isSettling()).toBe(false);

        await vi.runAllTimersAsync();
        expect(calls).toHaveLength(1);
    });

    it('falls back to nearest target when exact row never materializes', async () => {
        vi.useFakeTimers();
        let scroll = 0;
        const calls: NativeJumpScrollCall[] = [];
        const settler = createNativeJumpSettler<{ id: string }>({
            isListReady: () => true,
            resolveKey: (target) => (target.id === 'nearest' ? 'nearest' : null),
            revealFolded: vi.fn(),
            resolveNearestFallback: () => ({ id: 'nearest' }),
            readList: () => ({
                scroll,
                scrollLength: 800,
                contentLength: 4000,
                headerSize: 32,
                topInset: 0,
                bottomInset: 0,
                indexByKey: (key) => (key === 'nearest' ? 4 : undefined),
                measuredSizeByKey: () => 100,
                positionAtIndex: () => 1200,
            }),
            scrollToIndex: (call) => {
                calls.push(call);
                // 1200 + 32 - 350 = 882
                scroll = 882;
            },
            maxMissingAttempts: 2,
        });

        settler.start({ id: 'missing' });
        await vi.runAllTimersAsync();
        expect(calls).toHaveLength(1);
        expect(calls[0].index).toBe(4);
        expect(settler.isSettling()).toBe(false);
    });
});
