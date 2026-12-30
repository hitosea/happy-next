import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
    Platform: { OS: 'web' },
}));

describe('sessionHoverCardController scroll suppression', () => {
    const listeners = new Map<string, Set<EventListener>>();

    class FakeNode {}
    class FakeElement extends FakeNode {
        parentElement: FakeElement | null = null;
        attrs = new Map<string, string>();
        rect = { top: 100, bottom: 142, left: 16, right: 280 };
        getBoundingClientRect = vi.fn(() => this.rect);
        contains(other: unknown) {
            let cur = other as FakeElement | null;
            while (cur) {
                if (cur === this) return true;
                cur = cur.parentElement;
            }
            return false;
        }
        getAttribute(name: string) {
            return this.attrs.get(name) ?? null;
        }
    }

    let elementAtPoint: FakeElement | null = null;

    beforeEach(() => {
        vi.useFakeTimers();
        vi.resetModules();
        listeners.clear();
        elementAtPoint = null;

        vi.stubGlobal('Node', FakeNode);
        vi.stubGlobal('Element', FakeElement);
        vi.stubGlobal('window', {
            addEventListener: (type: string, fn: EventListener) => {
                if (!listeners.has(type)) listeners.set(type, new Set());
                listeners.get(type)!.add(fn);
            },
            removeEventListener: (type: string, fn: EventListener) => {
                listeners.get(type)?.delete(fn);
            },
        });
        vi.stubGlobal('document', {
            elementFromPoint: vi.fn(() => elementAtPoint),
        });
        vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number);
        vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    function dispatch(type: string, event: Record<string, unknown>) {
        listeners.get(type)?.forEach((fn) => fn(event as unknown as Event));
    }

    it('suppresses rowEnter layout & reveals during scroll, then reveals row under stationary pointer once settled', async () => {
        const { sessionHoverCard } = await import('./sessionHoverCardController');
        sessionHoverCard.setEnabled(true);

        const scroller = new FakeElement();
        scroller.attrs.set('data-sessions-scroller', 'true');

        const row1El = new FakeElement();
        row1El.parentElement = scroller;
        const row2El = new FakeElement();
        row2El.parentElement = scroller;
        const row2Child = new FakeElement();
        row2Child.parentElement = row2El;

        const row1 = { owner: {}, sessionId: 's1', getElement: () => row1El as any, archive: vi.fn() };
        const row2 = { owner: {}, sessionId: 's2', getElement: () => row2El as any, archive: vi.fn() };

        sessionHoverCard.registerRowElement(row1El as any, () => row1);
        sessionHoverCard.registerRowElement(row2El as any, () => row2);

        // Initial hover shows row 1
        sessionHoverCard.rowEnter(row1);
        vi.advanceTimersByTime(16);
        expect(sessionHoverCard.getSnapshot()?.sessionId).toBe('s1');
        expect(row1El.getBoundingClientRect).toHaveBeenCalledTimes(1);

        // User starts wheeling on the sidebar: card closes immediately and suppresses rowEnter during scroll
        dispatch('wheel', { target: row1El, clientX: 120, clientY: 120 });
        expect(sessionHoverCard.getSnapshot()).toBeNull();

        // Safari fires synthetic pointerenter on row 2 while scrolling: must NOT measure layout or open card
        sessionHoverCard.rowEnter(row2);
        dispatch('scroll', { target: scroller });
        vi.advanceTimersByTime(60);
        expect(sessionHoverCard.getSnapshot()).toBeNull();
        expect(row2El.getBoundingClientRect).not.toHaveBeenCalled();

        // Scroll settles: row2Child is now under the stationary pointer -> hover card automatically reveals row 2
        elementAtPoint = row2Child;
        vi.advanceTimersByTime(160);
        expect(sessionHoverCard.getSnapshot()?.sessionId).toBe('s2');
        expect(row2El.getBoundingClientRect).toHaveBeenCalledTimes(1);
    });

    it('does not dismiss hover card when wheeling inside the card itself', async () => {
        const { sessionHoverCard } = await import('./sessionHoverCardController');
        sessionHoverCard.setEnabled(true);

        const rowEl = new FakeElement();
        const cardEl = new FakeElement();
        const cardChild = new FakeElement();
        cardChild.parentElement = cardEl;

        sessionHoverCard.setCardElement(cardEl as unknown as HTMLElement);
        const row = { owner: {}, sessionId: 's1', getElement: () => rowEl as any, archive: vi.fn() };
        sessionHoverCard.rowEnter(row);
        vi.advanceTimersByTime(16);
        expect(sessionHoverCard.getSnapshot()?.sessionId).toBe('s1');

        dispatch('wheel', { target: cardChild, clientX: 350, clientY: 200 });
        expect(sessionHoverCard.getSnapshot()?.sessionId).toBe('s1');
    });
});
