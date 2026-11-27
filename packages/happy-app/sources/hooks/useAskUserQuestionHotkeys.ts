import { useEffect, type RefObject } from 'react';
import { Platform } from 'react-native';

export type AskUserQuestionHotkeyHandlers = {
    /** Number of options the digit keys can pick (1-9). */
    optionCount: number;
    /** Called with the zero-based option index for digit keys 1-9. */
    onOption: (index: number) => void;
    /** Enter: next question, or submit on the last one. */
    onPrimary: () => void;
    /** Up / Down arrow: move the keyboard cursor through the rows (-1 / +1). */
    onMove: (delta: -1 | 1) => void;
    /** Left / Right arrow: previous / next question (-1 / +1). */
    onPage: (delta: -1 | 1) => void;
    /** Space: pick the row under the cursor. Returns false when there is no cursor yet. */
    onActivate: () => boolean;
};

function isEditable(target: EventTarget | null): boolean {
    const element = target as HTMLElement | null;
    if (!element) return false;
    const tag = element.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || element.isContentEditable;
}

function isButton(target: EventTarget | null): boolean {
    const element = target as HTMLElement | null;
    return !!element && (element.tagName === 'BUTTON' || element.getAttribute?.('role') === 'button');
}

/**
 * Keyboard answering for the question panel docked over the composer (web only): digits 1-9 pick
 * the option with that number — the number its badge shows — the arrow keys move a cursor through
 * the rows and Space picks the one under it, Left / Right turn the page, and Enter moves on / submits.
 *
 * Active only while the panel is mounted. Keys typed into a text field are left alone, so the
 * panel's own "type your answer" row (and anything else focused) keeps digits and Enter; that row
 * submits on Enter by itself. The handlers are read through a ref the panel refreshes on every
 * render, so the listener is installed once and always sees the current question.
 */
export function useAskUserQuestionHotkeys(latest: RefObject<AskUserQuestionHotkeyHandlers | null>) {
    useEffect(() => {
        if (Platform.OS !== 'web' || typeof document === 'undefined') return;
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.defaultPrevented || event.isComposing) return;
            if (event.metaKey || event.ctrlKey || event.altKey) return;
            if (isEditable(event.target)) return;
            const handlers = latest.current;
            if (!handlers) return;
            const { optionCount, onOption, onPrimary, onMove, onPage, onActivate } = handlers;
            if (/^[1-9]$/.test(event.key)) {
                const index = Number(event.key) - 1;
                if (index >= optionCount) return;
                event.preventDefault();
                onOption(index);
                return;
            }
            if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
                event.preventDefault();
                onMove(event.key === 'ArrowUp' ? -1 : 1);
                return;
            }
            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                event.preventDefault();
                onPage(event.key === 'ArrowLeft' ? -1 : 1);
                return;
            }
            // A focused button (the one just clicked) presses itself on Space and Enter.
            if (event.key === ' ' && !event.shiftKey && !isButton(event.target)) {
                if (onActivate()) event.preventDefault();
                return;
            }
            if (event.key === 'Enter' && !event.shiftKey && !isButton(event.target)) {
                event.preventDefault();
                onPrimary();
            }
        };
        document.addEventListener('keydown', handleKeyDown);
        return () => document.removeEventListener('keydown', handleKeyDown);
    }, []);
}
