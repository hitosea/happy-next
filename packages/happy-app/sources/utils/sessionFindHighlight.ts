import type { SessionFindActiveTarget } from './sessionFindSearch';

export interface SessionFindViewportRect {
    top: number;
    bottom: number;
    left: number;
    right: number;
}

export function clearSessionFindHighlights(_container?: HTMLElement | null): void {
    // Native platforms do not use DOM range overlay highlights.
}

export function applySessionFindHighlights(_params: {
    container: HTMLElement | null;
    query: string;
    caseSensitive: boolean;
    dark?: boolean;
    activeTarget: SessionFindActiveTarget | null;
}): {
    domCountsByMessageId: Map<string, number>;
    activeRect: SessionFindViewportRect | null;
    activeRowEl: HTMLElement | null;
} {
    return {
        domCountsByMessageId: new Map(),
        activeRect: null,
        activeRowEl: null,
    };
}
