import { Platform } from 'react-native';
import { shouldDismissSessionMenuOnScroll, type ScrollTarget } from './sessionContextMenuScroll';

// After a click, how long before the card shows again — and only once the pointer has moved since.
const REOPEN_DELAY = 500;
// Short grace period before hiding when the pointer leaves a row or the card: bridges the 2px
// gap between rows at normal pointer speed so the card stays mounted and slides smoothly instead
// of unmounting and snapping back in.
const HIDE_DELAY = 60;

export type HoverAnchorRect = { top: number; bottom: number; left: number; right: number };

export type HoverCardState = {
    owner: object;
    sessionId: string;
    anchor: HoverAnchorRect;
};

type HoveredRow = {
    owner: object;
    sessionId: string;
    getElement: () => ScrollTarget | null;
    // The row's own archive flow: its confirmation outlives the card, which closes on the way.
    archive: () => void;
};

let shown: (HoverCardState & Pick<HoveredRow, 'getElement' | 'archive'>) | null = null;
let snapshot: HoverCardState | null = null;
let hoveredRow: HoveredRow | null = null;
let overCard = false;
let editing = false;
let blocked = false;
let enabled = false;
let waitForMove = false;
let lastPointerDownAt = 0;
let showTimer: ReturnType<typeof setTimeout> | null = null;
let showFrame: number | null = null;
let hideTimer: ReturnType<typeof setTimeout> | null = null;
let cardElement: HTMLElement | null = null;
const listeners = new Set<() => void>();

function emit() {
    snapshot = shown && { owner: shown.owner, sessionId: shown.sessionId, anchor: shown.anchor };
    listeners.forEach(listener => listener());
}

function clearShowTimer() {
    if (showTimer !== null) clearTimeout(showTimer);
    showTimer = null;
    if (showFrame !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(showFrame);
    }
    showFrame = null;
}

function clearHideTimer() {
    if (hideTimer !== null) clearTimeout(hideTimer);
    hideTimer = null;
}

function close() {
    clearShowTimer();
    clearHideTimer();
    overCard = false;
    editing = false;
    if (shown === null) return;
    shown = null;
    emit();
}

// Moves the one card to the hovered row — a new position and session, never a second card.
function reveal() {
    showTimer = null;
    showFrame = null;
    if (hoveredRow === null || blocked || !enabled) return;
    const element = hoveredRow.getElement() as unknown as Element | null;
    if (!element?.getBoundingClientRect) return;
    const rect = element.getBoundingClientRect();
    clearHideTimer();
    shown = {
        owner: hoveredRow.owner,
        sessionId: hoveredRow.sessionId,
        getElement: hoveredRow.getElement,
        archive: hoveredRow.archive,
        anchor: { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right },
    };
    emit();
}

function requestShow() {
    // Mid-edit, the card stays with the session being renamed.
    if (editing && shown !== null && shown.owner !== hoveredRow?.owner) return;
    const wait = lastPointerDownAt + REOPEN_DELAY - Date.now();
    if (wait > 0) {
        clearShowTimer();
        showTimer = setTimeout(reveal, wait);
    } else if (typeof requestAnimationFrame === 'function') {
        // Coalesce rapid pointerenter events during fast sweeps into at most one layout+render per frame.
        if (showTimer !== null) {
            clearTimeout(showTimer);
            showTimer = null;
        }
        if (showFrame === null) {
            showFrame = requestAnimationFrame(reveal);
        }
    } else {
        clearShowTimer();
        reveal();
    }
}

// Hides shortly after the pointer is on neither a row nor the card: long enough to bridge the
// 2px gap between rows without unmounting the card, short enough to feel instant on exit.
function scheduleHide() {
    if (editing || hideTimer !== null) return;
    hideTimer = setTimeout(() => {
        hideTimer = null;
        if (hoveredRow === null && !overCard && !editing) close();
    }, HIDE_DELAY);
}

if (Platform.OS === 'web' && typeof window !== 'undefined') {
    window.addEventListener('pointerdown', (event) => {
        lastPointerDownAt = Date.now();
        if (event.target instanceof Node && cardElement?.contains(event.target)) return;
        close();
        waitForMove = hoveredRow !== null;
    }, true);
    window.addEventListener('scroll', (event) => {
        if (shown !== null && shouldDismissSessionMenuOnScroll(event.target as ScrollTarget, shown.getElement())) close();
    }, true);
}

/**
 * The session hover card's one shared state (web): which session it shows and where. Rows report
 * the pointer; the card shows as soon as it enters a row, follows it from row to row, and hides as
 * soon as the pointer is on neither the row nor the card. A click outside the card hides it until the pointer
 * moves again, and no sooner than half a second after the click.
 */
export const sessionHoverCard = {
    subscribe(listener: () => void) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
    },
    getSnapshot: () => snapshot,

    rowEnter(row: HoveredRow) {
        hoveredRow = row;
        waitForMove = false;
        clearHideTimer();
        requestShow();
    },
    rowMove(owner: object) {
        if (!waitForMove || hoveredRow?.owner !== owner) return;
        waitForMove = false;
        requestShow();
    },
    rowLeave(owner: object) {
        if (hoveredRow?.owner !== owner) return;
        hoveredRow = null;
        waitForMove = false;
        clearShowTimer();
        scheduleHide();
    },
    // The row's own menu takes the card's place.
    dismiss(owner: object) {
        if (hoveredRow?.owner === owner) clearShowTimer();
        if (shown?.owner === owner) close();
    },
    // Only the wide layout, with the machine rail beside the list, has hover cards.
    setEnabled(value: boolean) {
        enabled = value;
        if (!value) close();
    },
    // While a row's menu is open, no card shows over it.
    setBlocked(value: boolean) {
        blocked = value;
        if (value) close();
    },

    // Hands off to the row, whose dialog takes the card's place.
    archive() {
        const archive = shown?.archive;
        close();
        archive?.();
    },
    // Closes the card immediately (e.g. when a link inside the card navigates away).
    close() {
        close();
    },

    setCardElement(element: HTMLElement | null) {
        cardElement = element;
    },
    cardEnter() {
        overCard = true;
        clearHideTimer();
    },
    cardLeave() {
        overCard = false;
        scheduleHide();
    },
    setEditing(value: boolean) {
        editing = value;
        if (value) return;
        if (hoveredRow !== null && hoveredRow.owner !== shown?.owner) {
            requestShow();
        } else if (hoveredRow === null && !overCard) {
            scheduleHide();
        }
    },
};
